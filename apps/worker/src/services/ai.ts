import { logger } from "@kagchi/robochi-core";
import OpenAI from "openai";
import type { ChatCompletionMessageParam, ChatCompletionTool } from "openai/resources/chat/completions";
import type { RepoContext } from "../github";

export type IntentClassification = "work_on_it" | "general_question";

/** Plain chat helpers the worker needs for intent classification and Q&A. */
export interface AssistantService {
	classifyIntent(issueTitle: string, issueBody: string, commentText: string): Promise<IntentClassification>;
	answerQuestion(repoContext: RepoContext, issueTitle: string, issueBody: string, commentText: string): Promise<string>;
}

export interface AgentToolCall {
	id: string;
	type: "function";
	function: {
		name: string;
		arguments: string;
	};
}

export interface AgentChatMessage {
	role: "system" | "user" | "assistant" | "tool";
	content: string | null;
	tool_call_id?: string;
	tool_calls?: AgentToolCall[];
}

export interface AgentToolTurn {
	assistantMessage: AgentChatMessage;
	toolCalls: AgentToolCall[];
}

const AGENT_TOOLS: ChatCompletionTool[] = [
	{
		type: "function",
		function: {
			name: "list_files",
			description: "List files and directories at a relative path inside the issue worktree.",
			parameters: {
				type: "object",
				properties: {
					path: { type: "string", description: "Relative directory path. Use . for the root." }
				},
				additionalProperties: false
			}
		}
	},
	{
		type: "function",
		function: {
			name: "read_file",
			description: "Read a UTF-8 text file from the issue worktree.",
			parameters: {
				type: "object",
				properties: {
					path: { type: "string", description: "Relative file path." }
				},
				required: ["path"],
				additionalProperties: false
			}
		}
	},
	{
		type: "function",
		function: {
			name: "write_file",
			description: "Create or replace a UTF-8 text file inside the issue worktree with its complete new contents.",
			parameters: {
				type: "object",
				properties: {
					path: { type: "string", description: "Relative file path." },
					content: { type: "string", description: "Complete file contents." }
				},
				required: ["path", "content"],
				additionalProperties: false
			}
		}
	},
	{
		type: "function",
		function: {
			name: "delete_file",
			description: "Delete a file from the issue worktree.",
			parameters: {
				type: "object",
				properties: {
					path: { type: "string", description: "Relative file path." }
				},
				required: ["path"],
				additionalProperties: false
			}
		}
	},
	{
		type: "function",
		function: {
			name: "run_command",
			description: "Run one finite, non-interactive command inside the issue worktree.",
			parameters: {
				type: "object",
				properties: {
					command: { type: "string", description: "A finite shell command allowed by the Docker runtime." }
				},
				required: ["command"],
				additionalProperties: false
			}
		}
	},
	{
		type: "function",
		function: {
			name: "create_vm",
			description:
				"Create a fresh disposable VM (a GitHub Actions container with Bun 1.5 and the repository checked out) and run a shell command in it. Use it when a task needs a clean runtime or an isolated environment.",
			parameters: {
				type: "object",
				properties: {
					command: { type: "string", description: "Shell command the VM runs after checking out the repository." },
					label: { type: "string", description: "Optional short label for the run." }
				},
				required: ["command"],
				additionalProperties: false
			}
		}
	},
	{
		type: "function",
		function: {
			name: "vm_status",
			description: "List recent VM runs (no arguments) or read one VM run's status, jobs and log tail (run_id).",
			parameters: {
				type: "object",
				properties: {
					run_id: { type: "number", description: "Workflow run id to inspect." }
				},
				additionalProperties: false
			}
		}
	},
	{
		type: "function",
		function: {
			name: "finish",
			description: "Finish the task after the repository has been fully implemented and internally verified.",
			parameters: {
				type: "object",
				properties: {
					plan: { type: "string", description: "Concise summary of the completed implementation." },
					pr_title: {
						type: "string",
						description: 'Conventional-commit style pull request title describing the change, e.g. "feat: add notes stats endpoint".'
					},
					verify_commands: {
						type: "array",
						items: { type: "string" },
						description: "Optional finite verification commands."
					}
				},
				required: ["plan"],
				additionalProperties: false
			}
		}
	}
];

export class AIService {
	private client: OpenAI;
	private model: string;

	constructor(apiBaseUrl: string, apiKey: string, model: string) {
		this.client = new OpenAI({
			apiKey,
			baseURL: apiBaseUrl,
			timeout: 120_000,
			maxRetries: 0
		});
		this.model = model;
	}

	private async complete(messages: ChatCompletionMessageParam[], maxTokens: number, temperature: number, tools = false): Promise<OpenAI.Chat.Completions.ChatCompletion> {
		return this.client.chat.completions.create({
			model: this.model,
			messages,
			temperature,
			max_tokens: maxTokens,
			...(tools ? { tools: AGENT_TOOLS, tool_choice: "required" as const } : {})
		});
	}

	async answerQuestion(repoContext: RepoContext, issueTitle: string, issueBody: string, commentText: string): Promise<string> {
		const systemPrompt = `You are a helpful GitHub bot assistant working on the repository ${repoContext.name}.

Repository context:
- Language: ${repoContext.language || "unknown"}
- Description: ${repoContext.description || "(none)"}
- Default branch: ${repoContext.defaultBranch}
- Root files: ${repoContext.tree.join(", ") || "(empty)"}

${repoContext.readme ? `README (excerpt):\n${repoContext.readme.slice(0, 3000)}` : ""}

Answer the user's question about the issue concisely and accurately.

Be:
- Direct and to the point
- Technical but clear
- Markdown formatted when helpful
- Specific to THIS repository's stack and conventions

Do not offer to implement the solution unless explicitly asked.`;

		const userPrompt = `Issue Title: ${issueTitle}

Issue Body:
${issueBody}

User Question:
${commentText}

Answer:`;

		try {
			const completion = await this.complete(
				[
					{ role: "system", content: systemPrompt },
					{ role: "user", content: userPrompt }
				],
				8000,
				0.5
			);
			const content = completion.choices?.[0]?.message?.content?.trim();
			if (!content) {
				throw new Error("Empty response from AI API");
			}
			return content;
		} catch (error) {
			if (error instanceof Error) {
				logger.error(`Failed to answer question: ${error.message}`);
			}
			throw error;
		}
	}

	async classifyIntent(issueTitle: string, issueBody: string, commentText: string): Promise<IntentClassification> {
		const explicitWorkRequest = /\b(work on|implement|fix|develop|solve|continue|go ahead|do it|create (?:a )?(?:pr|pull request)|open (?:a )?(?:pr|pull request))\b/i;
		if (explicitWorkRequest.test(commentText)) {
			return "work_on_it";
		}

		const systemPrompt = `Classify the user's comment as either "work_on_it" or "general_question".

Use "work_on_it" when the user explicitly asks you to implement, fix, develop, work on, solve, continue, or open a pull request for the issue.
Use "general_question" when the user only asks for information, clarification, help, or discussion.

Respond with only one label: work_on_it or general_question.`;

		const userPrompt = `Issue Title: ${issueTitle}

Issue Body:
${issueBody}

Comment:
${commentText}

Classification:`;

		try {
			const completion = await this.complete(
				[
					{ role: "system", content: systemPrompt },
					{ role: "user", content: userPrompt }
				],
				300,
				0.3
			);
			const classification = completion.choices?.[0]?.message?.content?.trim().toLowerCase();
			if (classification === "work_on_it" || classification === "general_question") {
				return classification;
			}

			logger.warn(`Unexpected AI classification response: ${classification}, defaulting to general_question`);
			return "general_question";
		} catch (error) {
			if (error instanceof Error) {
				logger.error(`Failed to classify intent: ${error.message}`);
			}
			throw error;
		}
	}

	async nextToolTurn(messages: AgentChatMessage[], mode: "implement" | "fix"): Promise<AgentToolTurn> {
		const maxAttempts = 3;

		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			const attemptMessages =
				attempt === 1 ? messages : [...messages, { role: "user" as const, content: "Your previous response contained no tool call. Call an available tool now; do not reply with prose." }];

			try {
				const completion = await this.complete(attemptMessages as unknown as ChatCompletionMessageParam[], 12_000, mode === "fix" ? 0.3 : 0.5, true);
				const rawMessage = completion.choices?.[0]?.message;
				if (!rawMessage) {
					throw new Error("Empty response from AI API");
				}

				const toolCalls = (rawMessage.tool_calls ?? [])
					.filter((call) => call.type === "function")
					.map((call) => ({
						id: call.id,
						type: "function" as const,
						function: {
							name: call.function.name,
							arguments: call.function.arguments
						}
					}));

				if (toolCalls.length === 0) {
					throw new Error("AI did not call a tool");
				}

				return {
					assistantMessage: {
						role: "assistant",
						content: rawMessage.content ?? null,
						tool_calls: toolCalls
					},
					toolCalls
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (attempt === maxAttempts) {
					logger.error(`Failed to get AI tool calls after ${maxAttempts} attempts: ${message}`);
					throw error;
				}

				logger.warn(`AI tool-call attempt ${attempt}/${maxAttempts} failed: ${message}; retrying`);
				await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
			}
		}

		throw new Error("Failed to get AI tool calls");
	}
}
