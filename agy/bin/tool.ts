#!/usr/bin/env node
// `tool <name> [arguments]` in an Antigravity (`agy`) shell: Pi's `tool` command (extensions/bash
// bridge.ts) for agy. It calls any of the agent's harness tools with Pi's argument syntax, help and
// output (runToolCommand), so a command can run a tool and act on its result in one step:
// - `edit` (`tool edit - <<'EOF'`: atomic multi-file SEARCH/REPLACE blocks, tracked as the
//   conversation's own writes) and `read`, run here;
// - the pi-harness MCP tools (goal, workflow, explore, fix_loop, note_improvement, …), run in this
//   process as the MCP server runs them (agy/mcp/server.ts);
// - inside T3, T3's `t3-code` tools (delegate_task, t3_thread_read, …), through T3's MCP endpoint
//   (agy/t3-mcp.ts), fetched only when a name is none of the above or the list is asked for.
// Antigravity's own tools (view_file, run_command, …) live in its harness and cannot be reached.
// An image in a result is written to a temporary file, whose path stands for it in the output.

import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { runToolCommand } from "../../extensions/bash/bridge.ts";
import { EDIT_BLOCKS_HELP } from "../../extensions/bash/edit-blocks.ts";
import { applyEditBlocks } from "../edit-runtime.ts";
import { createHarnessMcpConfig } from "../mcp/server.ts";
import { agyConversationId } from "../state.ts";
import { type McpToolResult, T3Mcp } from "../t3-mcp.ts";

interface CliTool {
	name: string;
	description: string;
	parameters: Record<string, unknown>;
	run: (args: Record<string, unknown>) => Promise<McpToolResult>;
}

const text = (value: string, isError = false): McpToolResult => ({ content: [{ type: "text", text: value }], ...(isError ? { isError } : {}) });

const READ: CliTool = {
	name: "read",
	description: "Print a file's lines: from `offset` (1-based), at most `limit` of them.",
	parameters: {
		type: "object",
		properties: { path: { type: "string", description: "The file, relative to the shell's directory." }, offset: { type: "integer" }, limit: { type: "integer" } },
		required: ["path"],
	},
	run: async ({ path, offset, limit }) => {
		const file = resolve(String(path));
		if (!existsSync(file)) return text(`no such file: ${file}`, true);
		const lines = readFileSync(file, "utf8").split("\n");
		const start = Math.max(1, typeof offset === "number" ? offset : 1);
		const count = typeof limit === "number" && limit > 0 ? limit : lines.length;
		return text(lines.slice(start - 1, start - 1 + count).join("\n"));
	},
};

const EDIT: CliTool = {
	name: "edit",
	description: `Apply SEARCH/REPLACE blocks for several files from stdin, per-file atomically: \`tool edit - <<'EOF'\`.\n\n${EDIT_BLOCKS_HELP}`,
	parameters: { type: "object", properties: {} },
	run: async () => text("use `tool edit -` with the blocks on stdin", true),
};

async function readStdin(): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
	return Buffer.concat(chunks).toString("utf8");
}

async function main(): Promise<number> {
	const argv = process.argv.slice(2);
	const cwd = process.cwd();
	const [name, ...rest] = argv;

	if (name === "edit" && rest.length === 1 && rest[0] === "-") {
		const result = await applyEditBlocks(await readStdin(), { cwd, conversationId: agyConversationId() });
		process.stdout.write(result.stdout);
		process.stderr.write(result.stderr);
		return result.code;
	}

	const harness = createHarnessMcpConfig({ cwd });
	const tools: CliTool[] = [
		EDIT,
		READ,
		...harness.listTools().map((tool) => ({
			name: tool.name,
			description: tool.description,
			parameters: tool.inputSchema,
			run: (args: Record<string, unknown>) => harness.callTool(tool.name, args),
		})),
	];
	const listing = name === undefined || name === "--help" || name === "-h" || name === "help";
	const t3 = T3Mcp.fromEnv();
	if (t3 && (listing || !tools.some((tool) => tool.name === name))) {
		for (const tool of await t3.listTools()) {
			if (tools.some((known) => known.name === tool.name)) continue;
			tools.push({ name: tool.name, description: tool.description ?? "", parameters: tool.inputSchema ?? { type: "object", properties: {} }, run: (args) => t3.callTool(tool.name, args) });
		}
	}

	let images: string | undefined;
	const attach = (image: { data: string; mimeType: string }) => {
		images ??= mkdtempSync(join(tmpdir(), "agy-tool-"));
		const file = join(images, `image-${Date.now()}.${image.mimeType.split("/")[1] ?? "png"}`);
		writeFileSync(file, Buffer.from(image.data, "base64"));
		return `[image: ${file}]`;
	};
	const ctx = {
		cwd,
		tools: tools as unknown as AgentTool[],
		executeTool: async (toolName: string, args: unknown) => {
			const tool = tools.find((candidate) => candidate.name === toolName)!;
			const result = await tool.run(args as Record<string, unknown>);
			return { result: { content: result.content ?? [], details: undefined, ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }) }, isError: result.isError === true };
		},
	} as unknown as Pick<ExtensionToolContext, "tools" | "executeTool" | "cwd">;
	const stdin = argv.includes("-") ? await readStdin() : undefined;
	try {
		const response = await runToolCommand(ctx, { argv, cwd, ...(stdin === undefined ? {} : { stdin }) }, attach, new AbortController().signal);
		process.stdout.write(response.stdout);
		process.stderr.write(response.stderr);
		return response.code;
	} finally {
		await t3?.close();
	}
}

main().then(
	(code) => {
		process.exitCode = code;
	},
	(error) => {
		process.stderr.write(`tool: ${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
	},
);
