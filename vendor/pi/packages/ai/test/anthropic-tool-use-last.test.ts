import { describe, expect, it } from "vitest";
import { streamSimple } from "../src/compat.ts";
import type { AssistantMessage, Context, Model } from "../src/types.ts";

// Anthropic rejects a request whose history has an assistant turn with a block after its `tool_use`
// blocks: "This model does not support assistant message prefill. The conversation must end with a
// user message." (claude-opus-5-5, 2026-11-24: a harness extension appended text to a reply that
// called a tool, and the request after its tool result failed).

interface AnthropicPayload {
	messages: Array<{ role: string; content: string | Array<Record<string, unknown>> }>;
}

class PayloadCaptured extends Error {}

const model: Model<"anthropic-messages"> = {
	id: "claude-test",
	name: "Claude Test",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "http://127.0.0.1:9",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200000,
	maxTokens: 1024,
};

const reply = (content: AssistantMessage["content"]): AssistantMessage => ({
	role: "assistant",
	content,
	api: "anthropic-messages",
	provider: "anthropic",
	model: "claude-test",
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "toolUse",
	timestamp: 0,
});

const result = (toolCallId: string) => ({
	role: "toolResult" as const,
	toolCallId,
	toolName: "submit",
	content: [{ type: "text" as const, text: "Validation failed" }],
	isError: true,
	timestamp: 0,
});

async function wireMessages(context: Context): Promise<AnthropicPayload["messages"]> {
	let captured: AnthropicPayload | undefined;
	const stream = streamSimple(model, context, {
		apiKey: "fake-key",
		cacheRetention: "none",
		onPayload: (payload) => {
			captured = payload as AnthropicPayload;
			throw new PayloadCaptured();
		},
	});
	await stream.result();
	if (!captured) throw new Error("Expected payload capture before request");
	return captured.messages;
}

const blockTypes = (message: AnthropicPayload["messages"][number]) =>
	Array.isArray(message.content) ? message.content.map((block) => block.type) : ["string"];

describe("Anthropic assistant turns end with their tool_use blocks", () => {
	it("moves text written after a tool call before it, keeping thinking first", async () => {
		const messages = await wireMessages({
			messages: [
				{ role: "user", content: "Submit", timestamp: 0 },
				reply([
					{ type: "thinking", thinking: "Submit it.", thinkingSignature: "sig" },
					{ type: "toolCall", id: "call_1", name: "submit", arguments: { a: 1 } },
					{ type: "text", text: "Result (submit): {}" },
				]),
				result("call_1"),
			],
		});
		expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
		expect(blockTypes(messages[1]!)).toEqual(["thinking", "text", "tool_use"]);
		expect(messages[1]!.content).toContainEqual({ type: "text", text: "Result (submit): {}" });
	});

	it("keeps parallel tool calls in their order after all other blocks", async () => {
		const messages = await wireMessages({
			messages: [
				{ role: "user", content: "Read both", timestamp: 0 },
				reply([
					{ type: "text", text: "First" },
					{ type: "toolCall", id: "call_1", name: "submit", arguments: {} },
					{ type: "text", text: "Second" },
					{ type: "toolCall", id: "call_2", name: "submit", arguments: {} },
					{ type: "text", text: "Third" },
				]),
				result("call_1"),
				result("call_2"),
			],
		});
		const content = messages[1]!.content as Array<Record<string, unknown>>;
		expect(content.map((block) => block.text ?? block.id)).toEqual(["First", "Second", "Third", "call_1", "call_2"]);
		expect(blockTypes(messages[2]!)).toEqual(["tool_result", "tool_result"]);
	});

	it("leaves a reply that already ends with its tool calls, or calls none, as it is", async () => {
		const messages = await wireMessages({
			messages: [
				{ role: "user", content: "Go", timestamp: 0 },
				reply([
					{ type: "thinking", thinking: "Plan.", thinkingSignature: "sig" },
					{ type: "text", text: "Calling" },
					{ type: "toolCall", id: "call_1", name: "submit", arguments: {} },
				]),
				result("call_1"),
				{ ...reply([{ type: "text", text: "Done" }]), stopReason: "stop" },
				{ role: "user", content: "Again", timestamp: 0 },
			],
		});
		expect(blockTypes(messages[1]!)).toEqual(["thinking", "text", "tool_use"]);
		expect(messages[3]).toEqual({ role: "assistant", content: [{ type: "text", text: "Done" }] });
	});

	it("drops a blank text block after the tool call, which then ends the turn", async () => {
		const messages = await wireMessages({
			messages: [
				{ role: "user", content: "Go", timestamp: 0 },
				reply([
					{ type: "toolCall", id: "call_1", name: "submit", arguments: {} },
					{ type: "text", text: "  " },
				]),
				result("call_1"),
			],
		});
		expect(blockTypes(messages[1]!)).toEqual(["tool_use"]);
	});
});
