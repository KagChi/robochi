function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function containsBotMention(body: string, botUsername: string): boolean {
	if (!body || !botUsername) {
		return false;
	}

	return new RegExp(`@${escapeRegExp(botUsername)}(?![A-Za-z0-9_-])`, "i").test(body);
}
