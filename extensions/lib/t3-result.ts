// Reading t3's MCP tool results from a session: shared by the goal (delegated tasks it may wait on)
// and the thread-wait guard (a wait that timed out).

/** t3's MCP tools, as its bridge registers them (also under a hidden canonical name). */
export const T3_TOOL = /^mcp__t3[-_]code__/;

/** The text of a message's content. */
export const contentText = (content: string | readonly { type: string; text?: string }[]) => (typeof content === "string" ? content : content.map((c) => (c.type === "text" ? (c.text ?? "") : "")).join(""));

type Block = { type: string; text?: string };

/** The text blocks of a content list, one per line. */
export const blockText = (blocks: readonly Block[]) => blocks.flatMap((block) => (block.type === "text" && block.text ? [block.text] : [])).join("\n");

/**
 * An MCP tool's own answer in a session's tool result. Pi's MCP adapter (`details: { server, tool }`)
 * returns the whole `CallToolResult` as `structuredContent`, also for an error: `data` is the tool's
 * own structured content; `text` its text blocks untruncated (the model's copy cuts the middle of a
 * text over 20 KB), else the model's content when the tool sent other blocks (resources, links,
 * images) or none (its structured content as JSON, the error fallback). Undefined for other tools
 * and for MCP results that are no `CallToolResult` (`read_mcp_resource`).
 */
export function mcpAnswer(result: { content?: readonly Block[]; structuredContent?: unknown; details?: unknown }): { data: unknown; text: string } | undefined {
	const details = result.details as { server?: unknown; tool?: unknown } | undefined;
	const envelope = result.structuredContent as { content?: unknown; structuredContent?: unknown } | undefined;
	if (typeof details?.server !== "string" || typeof details.tool !== "string" || !Array.isArray(envelope?.content)) return undefined;
	const blocks = envelope.content as Block[];
	const own = blocks.length > 0 && blocks.every((block) => block.type === "text");
	return { data: envelope.structuredContent, text: own ? blockText(blocks) : blockText(result.content ?? []) };
}

/** The JSON object a text holds, if it is one. */
export const parseObject = (text: string): Record<string, unknown> | undefined => {
	try {
		const value: unknown = JSON.parse(text);
		return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
};

/** A non-empty string, else undefined. */
export const str = (value: unknown) => (typeof value === "string" && value ? value : undefined);

/** A duration for a message to the agent: seconds below a minute, else minutes. */
export const ago = (ms: number) => {
	const s = Math.max(0, Math.round(ms / 1000));
	return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min`;
};
