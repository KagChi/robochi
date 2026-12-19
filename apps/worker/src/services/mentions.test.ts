import { describe, expect, test } from "bun:test";
import { containsBotMention } from "./mentions";

describe("containsBotMention", () => {
	test("matches the bot username case-insensitively", () => {
		expect(containsBotMention("@RoboChi please fix this", "robochi")).toBe(true);
	});

	test("does not match a longer username", () => {
		expect(containsBotMention("@robochi-extra please fix this", "robochi")).toBe(false);
	});

	test("handles punctuation around a mention", () => {
		expect(containsBotMention("@robochi, can you work on this?", "robochi")).toBe(true);
	});

	test("treats regex characters in usernames literally", () => {
		expect(containsBotMention("@robot.test run this", "robot.test")).toBe(true);
		expect(containsBotMention("@robotXtest run this", "robot.test")).toBe(false);
	});
});
