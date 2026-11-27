// A client of T3's MCP endpoint (the `t3-code` server) for agy's `tool` CLI (agy/bin/tool.ts).
//
// T3 gives every process of an Antigravity thread's agent its endpoint and authorization
// (`T3_ACP_MCP_ENDPOINT`, `T3_ACP_MCP_AUTHORIZATION`), as it does for its stdio bridge
// (t3code apps/server/src/mcp/AcpMcpStdioBridge.ts), whose protocol this follows: streamable HTTP
// MCP, a session opened by `initialize` and ended by DELETE, answers as JSON or as server-sent events.

import { parseObject } from "../extensions/lib/t3-result.ts";
import { T3, T3_PREFIX, t3CallVia } from "../extensions/workflow/t3.ts";

export interface McpTool {
	name: string;
	description?: string;
	inputSchema?: Record<string, unknown>;
}

export interface McpToolResult {
	content?: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
	structuredContent?: unknown;
	isError?: boolean;
}

interface Envelope {
	jsonrpc?: string;
	id?: string | number;
	method?: string;
	result?: unknown;
	error?: unknown;
}

const PROTOCOL_VERSION = "2025-06-18";

/** The JSON-RPC messages of a response body: one JSON value, or the `data:` events of a stream. */
export function responseMessages(contentType: string | null, body: string): Envelope[] {
	if (!body.trim()) return [];
	if (!contentType?.includes("text/event-stream")) {
		const parsed = JSON.parse(body) as Envelope | Envelope[];
		return Array.isArray(parsed) ? parsed : [parsed];
	}
	const messages: Envelope[] = [];
	for (const event of body.split(/\r?\n\r?\n/)) {
		const data = event
			.split(/\r?\n/)
			.filter((line) => line.startsWith("data:"))
			.map((line) => line.slice(5).replace(/^ /, ""))
			.join("\n");
		if (data) messages.push(JSON.parse(data) as Envelope);
	}
	return messages;
}

/**
 * The harness's t3 caller (extensions/workflow/t3.ts `T3`) over this client, as Pi builds it from its
 * session's `mcp__t3-code__*` tools: so agy's MCP server runs `explore` as the same t3 child thread.
 */
export function mcpT3(client: Pick<T3Mcp, "callTool">): T3 {
	return new T3(
		t3CallVia(async (name, args) => {
			const value = await client.callTool(name.slice(T3_PREFIX.length), args);
			const text = (value.content ?? []).flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
			return { isError: value.isError === true, text, value };
		}),
	);
}

export class T3Mcp {
	private session: string | null = null;
	private version: string | null = null;
	private nextId = 0;
	private opened: Promise<void> | undefined;

	private readonly endpoint: string;
	private readonly authorization: string;
	private readonly fetchImpl: typeof fetch;

	constructor(endpoint: string, authorization: string, fetchImpl: typeof fetch = fetch) {
		this.endpoint = endpoint;
		this.authorization = authorization;
		this.fetchImpl = fetchImpl;
	}

	/** T3's endpoint of this process's thread, if T3 started it. */
	static fromEnv(env: NodeJS.ProcessEnv = process.env): T3Mcp | undefined {
		const endpoint = env.T3_ACP_MCP_ENDPOINT;
		const authorization = env.T3_ACP_MCP_AUTHORIZATION;
		return endpoint && authorization ? new T3Mcp(endpoint, authorization) : undefined;
	}

	private headers(): Record<string, string> {
		return {
			accept: "application/json, text/event-stream",
			authorization: this.authorization,
			...(this.session ? { "mcp-session-id": this.session } : {}),
			...(this.version ? { "mcp-protocol-version": this.version } : {}),
		};
	}

	private async send(message: Envelope): Promise<Envelope[]> {
		const response = await this.fetchImpl(this.endpoint, { method: "POST", headers: { "content-type": "application/json", ...this.headers() }, body: JSON.stringify(message) });
		this.session = response.headers.get("mcp-session-id") ?? this.session;
		const body = await response.text();
		if (!response.ok) throw new Error(`T3's MCP endpoint answered HTTP ${response.status}${body ? `: ${body.slice(0, 300)}` : ""}`);
		const replies: Envelope[] = [];
		for (const envelope of responseMessages(response.headers.get("content-type"), body)) {
			// A request of the server's own (a ping, a question): nothing here can answer it.
			if (envelope.id !== undefined && typeof envelope.method === "string") {
				await this.send({ jsonrpc: "2.0", id: envelope.id, ...(envelope.method === "ping" ? { result: {} } : { error: { code: -32601, message: "not supported by the tool CLI" } }) });
				continue;
			}
			replies.push(envelope);
		}
		return replies;
	}

	private async request(method: string, params: unknown): Promise<unknown> {
		const id = `agy-tool-${this.nextId++}`;
		const reply = (await this.send({ jsonrpc: "2.0", id, method, params } as Envelope)).find((envelope) => envelope.id === id);
		if (!reply) throw new Error(`T3's MCP ${method} gave no answer`);
		if (reply.error !== undefined) throw new Error(`T3's MCP ${method} failed: ${JSON.stringify(reply.error)}`);
		return reply.result;
	}

	private open(): Promise<void> {
		this.opened ??= (async () => {
			const result = (await this.request("initialize", { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "pi-harness-agy-tool", version: "0.0.0" } })) as { protocolVersion?: string };
			this.version = result?.protocolVersion ?? PROTOCOL_VERSION;
			await this.send({ jsonrpc: "2.0", method: "notifications/initialized" });
		})();
		return this.opened;
	}

	async listTools(): Promise<McpTool[]> {
		await this.open();
		const tools: McpTool[] = [];
		let cursor: string | undefined;
		do {
			const page = (await this.request("tools/list", cursor ? { cursor } : {})) as { tools?: McpTool[]; nextCursor?: string };
			tools.push(...(page.tools ?? []));
			cursor = page.nextCursor;
		} while (cursor);
		return tools;
	}

	async callTool(name: string, args: Record<string, unknown>): Promise<McpToolResult> {
		await this.open();
		return (await this.request("tools/call", { name, arguments: args })) as McpToolResult;
	}

	/** End the session T3 opened for this client. */
	async close(): Promise<void> {
		if (!this.session) return;
		await this.fetchImpl(this.endpoint, { method: "DELETE", headers: this.headers() }).catch(() => undefined);
	}
}

/** The ids of the messages queued to `threadId` whose text starts with `head`. */
async function queuedWith(mcp: Pick<T3Mcp, "callTool">, threadId: string, head: string): Promise<string[]> {
	const ids: string[] = [];
	let cursor: unknown;
	do {
		const result = await mcp.callTool("t3_queue", { action: "list", threadId, ...(cursor === undefined ? {} : { cursor }) });
		const text = (result.content ?? []).flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
		const page = (result.structuredContent ?? (text ? parseObject(text) : undefined)) as { items?: { queuedRunId?: string; text?: string }[]; nextCursor?: unknown } | undefined;
		if (result.isError || !page) break;
		for (const item of page.items ?? []) if (item.queuedRunId && item.text?.startsWith(head)) ids.push(item.queuedRunId);
		cursor = page.nextCursor ?? undefined;
	} while (cursor !== undefined);
	return ids;
}

/**
 * Queue `message` to the agent's own T3 thread: it runs as the thread's next turn (at once when the
 * thread is idle). `what` names the message in the error T3's refusal is reported with.
 *
 * With `replace`, a message of the same kind (the same first line) still queued is cancelled first:
 * a queued message waits for the thread's run to end, and a run agy keeps open (its timers wake the
 * agent inside it) would otherwise collect one stale note per invocation (2026-11-27: 41 of them).
 */
export async function queueToThread(message: string, what: string, mcp = T3Mcp.fromEnv(), threadId = process.env.T3CODE_THREAD_ID, replace = false): Promise<void> {
	if (!mcp || !threadId) return;
	try {
		if (replace) {
			const head = message.split("\n", 1)[0]!;
			for (const queuedRunId of await queuedWith(mcp, threadId, head)) await mcp.callTool("t3_queue", { action: "cancel", threadId, queuedRunId });
		}
		const result = await mcp.callTool("t3_thread_send", { threadId, message, mode: "queue" });
		if (result.isError) process.stderr.write(`pi-harness agy: T3 refused ${what}: ${JSON.stringify(result.content)}\n`);
	} finally {
		await mcp.close();
	}
}
