// The tool experiments in real Pi sessions (faux model, the harness extensions loaded through the
// SDK): codemode, workflow and fix_loop (a harness workflow) per arm; workflow scripts, saved
// workflows and the quoting of sh`…`
// are active in arm B only.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { type JsonRpcRequest, LATEST_PROTOCOL_VERSION } from "@earendil-works/pi-mcp";
import { createInMemoryTransportPair } from "@earendil-works/pi-mcp/testing";
import type { JsonObject } from "@earendil-works/pi-ai";
import { type FauxResponseStep, fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import {
	type AgentSession,
	createAgentSession,
	createCodemodeExtension,
	createMcpExtension,
	DefaultResourceLoader,
	type ExtensionAPI,
	type ExtensionFactory,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { type Arm, hashArm } from "../extensions/lib/experiments.ts";
import { runShell } from "../extensions/lib/process.ts";
import prompt, { toolGuidelinesSection } from "../extensions/prompt/index.ts";
import workflow from "../extensions/workflow/index.ts";
import { HARNESS_WORKFLOWS } from "../extensions/workflow/library.ts";
import { sh } from "../extensions/workflow/sh.ts";
import { statusAnswer } from "../extensions/goal/wait.ts";
import { mcpAnswer } from "../extensions/lib/t3-result.ts";
import { t3Data } from "../extensions/workflow/t3.ts";

let faux: ReturnType<typeof registerFauxProvider>;
let runtime: ModelRuntime;
let dir: string;
let repo: string;
let experimentsDir: string;
let rulesDir: string;
const open: AgentSession[] = [];

before(async () => {
	faux = registerFauxProvider({ models: [{ id: "faux-1" }] });
	const scratch = mkdtempSync(join(tmpdir(), "tool-exp-runtime-"));
	runtime = await ModelRuntime.create({ authPath: join(scratch, "auth.json"), modelsPath: null });
	runtime.registerProvider("faux", {
		baseUrl: "http://localhost:0",
		apiKey: "faux",
		api: faux.api,
		models: [{ id: "faux-1", name: "Faux", api: faux.api, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 8000 }],
	});
});
after(() => faux.unregister());

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "tool-exp-"));
	repo = join(dir, "repo");
	mkdirSync(repo, { recursive: true });
	execFileSync("git", ["init", "-q"], { cwd: repo });
	experimentsDir = join(dir, "experiments");
	mkdirSync(experimentsDir);
	writeFileSync(join(experimentsDir, "codemode.md"), "---\ntools: codemode\n---\nUse codemode for batches.");
	writeFileSync(join(experimentsDir, "fix-loop.md"), "---\ntools: fix_loop\n---\n");
	writeFileSync(join(experimentsDir, "workflow.md"), "---\ntools: workflow\n---\n");
	rulesDir = join(dir, "rules");
});
afterEach(() => {
	for (const session of open.splice(0)) session.dispose();
	rmSync(dir, { recursive: true, force: true });
});

/** A session id whose hash puts it in `arm` of `experiment`. */
function idIn(arm: Arm, experiment: string, prefix = "0190a000-0000-7000-8000-"): string {
	for (let i = 0; ; i++) {
		const id = `${prefix}${String(i).padStart(12, "0")}`;
		if (hashArm(id, experiment) === arm) return id;
	}
}

/** A Pi session with the harness's prompt, workflow and the built-in codemode extensions. */
async function session(sessionManager: SessionManager, extra: ExtensionFactory[] = []): Promise<AgentSession> {
	const settingsManager = SettingsManager.inMemory({});
	const resourceLoader = new DefaultResourceLoader({
		cwd: repo,
		agentDir: dir,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noContextFiles: true,
		extensionFactories: [
			createCodemodeExtension({ mode: "on" }),
			(pi: ExtensionAPI) => prompt(pi, experimentsDir, rulesDir),
			(pi: ExtensionAPI) => workflow(pi, { experimentsDir, workflowDirs: () => [HARNESS_WORKFLOWS, join(repo, ".pi", "workflows")], modelRuntime: async () => runtime, agentDir: dir }),
			...extra,
		],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd: repo,
		agentDir: dir,
		model: runtime.getModel("faux", "faux-1"),
		modelRuntime: runtime,
		resourceLoader,
		sessionManager,
		settingsManager,
	});
	await session.bindExtensions({});
	open.push(session);
	return session;
}
const newSession = (id: string, extra?: ExtensionFactory[]) => session(SessionManager.create(repo, join(dir, "sessions"), { id }), extra);

const call = (name: string, args: JsonObject) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
const respond = (...steps: FauxResponseStep[]) => faux.setResponses(steps);
/** The text of the tool results in the session, in order. */
const results = (s: AgentSession) =>
	s.messages.flatMap((m) => (m.role === "toolResult" ? [{ tool: m.toolName, error: m.isError, text: m.content.map((c) => (c.type === "text" ? c.text : "")).join("") }] : []));

describe("rules", () => {
	test("promoted tools are on in every session, and a saved workflow follows the workflow rule", async () => {
		rmSync(experimentsDir, { recursive: true });
		mkdirSync(rulesDir);
		writeFileSync(join(rulesDir, "codemode.md"), "---\ntools: codemode\n---\nUse codemode for batches.");
		writeFileSync(join(rulesDir, "workflow.md"), "---\ntools: workflow\n---\nWrite procedures as workflows.");
		for (const arm of ["A", "B"] as const) {
			const s = await newSession(idIn(arm, "codemode"));
			let system = "";
			respond((context) => {
				system = JSON.stringify(context.messages.filter((m) => m.role === "system"));
				return fauxAssistantMessage("ok");
			});
			await s.prompt("go");
			for (const tool of ["codemode", "workflow", "fix_loop"]) assert.equal(s.getActiveToolNames().includes(tool), true, `${tool} for a session the old experiments put in ${arm}`);
			assert.match(system, /Use codemode for batches\./);
			assert.match(system, /Write procedures as workflows\./);
		}
		rmSync(join(rulesDir, "workflow.md"));
		const without = await newSession(idIn("B", "codemode", "0190d000-0000-7000-8000-"));
		respond(fauxAssistantMessage("ok"));
		await without.prompt("go");
		assert.deepEqual(["codemode", "workflow", "fix_loop"].map((tool) => without.getActiveToolNames().includes(tool)), [true, false, false], "without the rule the workflows stay off");
	});
});

describe("tool guidelines", () => {
	test("the active tools' guidelines reach the prompt as their own section, also with the harness's base prompt", async () => {
		const s = await newSession(idIn("A", "codemode"));
		let system = "";
		respond((context) => {
			system = JSON.stringify(context.messages.filter((m) => m.role === "system"));
			return fauxAssistantMessage("ok");
		});
		await s.prompt("go");
		assert.match(system, /<tool-guidelines>/);
		assert.match(system, /Use read to examine files instead of cat or sed\./, "a built-in tool's guideline");
		assert.match(system, /Inside a bash command, `tool <name> \[arguments\]`|Use workflow when a task is a procedure/, "a harness tool's guideline");
	});

	test("toolGuidelinesSection keeps the tools' order, adds global guidelines, and drops duplicates and blanks", () => {
		assert.equal(
			toolGuidelinesSection({ selectedTools: ["bash", "read", "none"], toolGuidelines: { read: ["R1", "shared"], bash: ["B1", " shared "], edit: ["E1"] }, promptGuidelines: ["G1", ""] }),
			"- B1\n- shared\n- R1\n- G1",
		);
		assert.equal(toolGuidelinesSection({ selectedTools: [], toolGuidelines: {}, promptGuidelines: [] }), "");
	});
});

describe("tools per arm", () => {
	test("codemode, workflow and fix_loop are declared in arm B only", async () => {
		const b = await newSession(idIn("B", "codemode"));
		let system = "";
		respond((context) => {
			system = JSON.stringify(context.messages.filter((m) => m.role === "system"));
			return fauxAssistantMessage("ok");
		});
		await b.prompt("go");
		const a = await newSession(idIn("A", "codemode"));
		respond(fauxAssistantMessage("ok"));
		await a.prompt("go");
		assert.equal(b.getActiveToolNames().includes("codemode"), true);
		assert.equal(a.getActiveToolNames().includes("codemode"), false);
		assert.match(system, /Use codemode for batches\./, "arm B's prompt section");
		for (const [tool, experiment] of [["fix_loop", "fix-loop"], ["workflow", "workflow"]]) {
			const inB = await newSession(idIn("B", experiment!, "0190c000-0000-7000-8000-"));
			respond(fauxAssistantMessage("ok"));
			await inB.prompt("go");
			assert.equal(inB.getActiveToolNames().includes(tool!), true, `${tool} in B`);
			const inA = await newSession(idIn("A", experiment!, "0190c000-0000-7000-8000-"));
			respond(fauxAssistantMessage("ok"));
			await inA.prompt("go");
			assert.equal(inA.getActiveToolNames().includes(tool!), false, `${tool} in A`);
		}
	});

	test("the first request already declares arm B's tools (they are part of the session's harness version)", async () => {
		const s = await newSession(idIn("B", "fix-loop"));
		let system = "";
		respond((context) => {
			// The prompt and tool declarations travel in the transcript's system messages.
			system = JSON.stringify(context.messages.filter((m) => m.role === "system"));
			return fauxAssistantMessage("ok");
		});
		await s.prompt("go");
		assert.match(system, /"name":"fix_loop"/);
	});

	test("codemode runs in arm B: a script calls a session tool", async () => {
		writeFileSync(join(repo, "notes.txt"), "from script\n");
		const s = await newSession(idIn("B", "codemode", "0190d000-0000-7000-8000-"));
		respond(call("codemode", { code: 'const r = await tools.read({ path: "notes.txt" }); return r;' }), fauxAssistantMessage("ok"));
		await s.prompt("go");
		const script = results(s)[0]!;
		assert.equal(script.error, false, script.text);
		assert.match(script.text, /Script completed/);
		assert.match(script.text, /from script/);
	});
});

describe("workflow in a session", () => {
	const double = 'export const meta = { description: "Double a number.", parameters: { type: "object", properties: { n: { type: "number" } }, required: ["n"] }, budget: 0.5 };\nexport default async function ({ n }) { return `double: ${n * 2}`; }\n';

	test("scripts call the session's tools through its pipeline; failures reject; the calls are recorded on the result", async () => {
		writeFileSync(join(repo, "notes.txt"), "alpha\nbeta\n");
		const s = await newSession(idIn("B", "workflow"));
		const code = [
			"const text = await tools.read({ path: 'notes.txt' });",
			"const listed = await tools.bash({ command: 'echo from-bash' });",
			"const failed = await tools.bash({ command: 'echo partial; exit 4' });",
			"let missing = '';",
			"try { await tools.read({ path: 'nope.txt' }); } catch (e) { missing = 'read failed'; }",
			"let unknown = '';",
			"try { await tools.no_such_tool({}); } catch (e) { unknown = (e as Error).message; }",
			"return [text.split('\\n')[1], listed.output.trim(), `${failed.output.trim()} ${failed.exit_code}`, missing, unknown].join(' | ');",
		].join("\n");
		respond(call("workflow", { code, budget: 0.1 }), fauxAssistantMessage("done"));
		await s.prompt("go");
		const [result] = results(s);
		assert.equal(result!.error, false, result!.text);
		assert.match(result!.text, /\n\nbeta \| from-bash \| partial 4 \| read failed \| .*no_such_tool/);
		const message = s.messages.find((m) => m.role === "toolResult")!;
		assert.ok(message.role === "toolResult");
		assert.deepEqual(message.nestedCalls?.calls.map((c) => c.name), ["read", "bash", "bash", "read", "no_such_tool"]);
	});

	test("an MCP tool resolves to its structured content, else its text, and its error rejects", async () => {
		// A server like t3's bridge: data as structuredContent (and JSON text with a note), text only, and an error
		// result. Pi's MCP adapter hands each to the session as the whole CallToolResult, also the error.
		const replies = {
			data: { content: [{ type: "text", text: '{"threadId":"t1"} and a note' }], structuredContent: { threadId: "t1", status: "running" } },
			text: { content: [{ type: "text", text: "first" }, { type: "text", text: "second" }] },
			error: { content: [{ type: "text", text: '{"_tag":"OrchestratorMcpFailure","code":"thread_not_sendable"}' }], isError: true },
			// Over the adapter's 20 KB cut of the model's copy: the script gets all of it.
			big: { content: [{ type: "text", text: `${"a".repeat(15_000)}|${"b".repeat(15_000)}` }] },
			// An error with no text: its structured content as JSON is its message.
			dataError: { content: [], structuredContent: { code: "task_not_found" }, isError: true },
			// A block that is no text: the adapter's text for it.
			resource: { content: [{ type: "resource", resource: { uri: "docs://a", mimeType: "text/plain", text: "resource body" } }] },
		};
		let listed!: () => void;
		const tools = new Promise<void>((resolve) => (listed = resolve));
		const mcp = createMcpExtension({
			loadConfig: () => ({ servers: [{ name: "fake", config: { url: "http://unused.invalid", exposure: "direct" }, source: "test" }], errors: [] }),
			createTransport: () => {
				const pair = createInMemoryTransportPair();
				const answer = (request: JsonRpcRequest): unknown =>
					request.method === "initialize"
						? { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1.0.0" } }
						: request.method === "tools/list"
							? { tools: [{ name: "probe", inputSchema: { type: "object", properties: { mode: { type: "string" } }, required: ["mode"] } }] }
							: request.method === "tools/call"
								? replies[(request.params as { arguments: { mode: keyof typeof replies } }).arguments.mode]
								: {};
				pair.server.onMessage((message) => {
					if (!("id" in message) || !("method" in message)) return;
					const request = message as JsonRpcRequest;
					queueMicrotask(() => {
						void pair.server.send({ jsonrpc: "2.0", id: request.id, result: answer(request) });
						if (request.method === "tools/list") listed();
					});
				});
				void pair.server.start();
				return pair.client;
			},
		});
		const s = await newSession(idIn("B", "workflow"), [mcp]);
		await tools;
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(s.getAllTools().some((t) => t.name === "mcp__fake__probe"), true);
		const code = [
			"const data = await tools.mcp__fake__probe({ mode: 'data' });",
			"const text = await tools.mcp__fake__probe({ mode: 'text' });",
			"let failed = 'resolved';",
			"try { failed = JSON.stringify(await tools.mcp__fake__probe({ mode: 'error' })); } catch (e) { failed = (e as Error).message; }",
			"const big = await tools.mcp__fake__probe({ mode: 'big' });",
			"let dataError = 'resolved';",
			"try { await tools.mcp__fake__probe({ mode: 'dataError' }); } catch (e) { dataError = (e as Error).message; }",
			"const resource = await tools.mcp__fake__probe({ mode: 'resource' });",
			"return JSON.stringify({ data, text, failed, big: [big.length, big.slice(14_998, 15_003)], dataError, resource });",
		].join("\n");
		respond(call("workflow", { code, budget: 0.1 }), fauxAssistantMessage("done"));
		await s.prompt("go");
		const [result] = results(s);
		assert.equal(result!.error, false, result!.text);
		const got = JSON.parse(result!.text.slice(result!.text.indexOf("\n\n") + 2)) as Record<string, unknown>;
		assert.match(String(got.dataError), /task_not_found/, "the error's structured content is its message");
		assert.match(String(got.resource), /resource body/);
		assert.deepEqual({ ...got, dataError: undefined, resource: undefined }, {
			data: { threadId: "t1", status: "running" },
			text: "first\nsecond",
			failed: '{"_tag":"OrchestratorMcpFailure","code":"thread_not_sendable"}',
			big: [30_001, "aa|bb"],
			dataError: undefined,
			resource: undefined,
		});
	});

	test("t3Data reads t3's data as a session's executor gives it, and a raw MCP result; no data is an error", () => {
		const data = { threadId: "t1", runId: "r1" };
		assert.deepEqual(t3Data("t3_thread_send", data, `${JSON.stringify(data)}Sent with mode auto.`), data);
		assert.deepEqual(t3Data("t3_thread_send", { content: [{ type: "text", text: "x" }], structuredContent: data }, "x"), data);
		assert.deepEqual(t3Data("t3_thread_send", { content: [{ type: "text", text: "x" }], structuredContent: { content: [{ type: "text", text: "x" }], structuredContent: data } }, "x"), data);
		assert.deepEqual(t3Data("task_status", JSON.stringify(data), JSON.stringify(data)), data);
		assert.throws(() => t3Data("task_status", "not json", "not json"), /t3 task_status returned no data: not json/);
		for (const none of [{}, [], { isError: false }, [data]]) assert.throws(() => t3Data("task_status", none, ""), /returned no data/, JSON.stringify(none));
	});

	test("mcpAnswer and statusAnswer read a tool's own answer from Pi's MCP result", () => {
		const data = { taskId: "node:a", status: "completed" };
		const pi = (envelope: Record<string, unknown>, content = [{ type: "text", text: "model copy" }]) => ({ content, details: { server: "t3-code", tool: "task_status" }, structuredContent: envelope });
		assert.deepEqual(mcpAnswer(pi({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data })), { data, text: JSON.stringify(data) });
		assert.deepEqual(mcpAnswer(pi({ content: [] })), { data: undefined, text: "model copy" }, "no blocks: the adapter's text");
		assert.equal(mcpAnswer({ content: [], details: { server: "s", tool: "read_mcp_resource" }, structuredContent: { contents: [] } }), undefined, "no CallToolResult");
		assert.equal(mcpAnswer({ content: [], structuredContent: { content: [] } }), undefined, "no MCP tool");
		// The goal asks t3's task_status through the session: t3's data, not Pi's envelope.
		assert.deepEqual(statusAnswer(pi({ content: [{ type: "text", text: "x" }], structuredContent: data }), false), { isError: false, text: "x", data });
		assert.deepEqual(statusAnswer(pi({ content: [{ type: "text", text: JSON.stringify(data) }] }), true), { isError: true, text: JSON.stringify(data), data });
		assert.deepEqual(statusAnswer({ content: [{ type: "text", text: "plain" }], structuredContent: data }, false), { isError: false, text: "plain", data }, "a raw MCP result (Antigravity)");
	});

	const workflowResults = (s: AgentSession) => results(s).filter((r) => r.tool === "workflow");

	test("a failing script is an error result", async () => {
		const s = await newSession(idIn("B", "workflow"));
		respond(call("workflow", { code: "throw new Error('nope');", budget: 0.1 }), fauxAssistantMessage("done"));
		await s.prompt("go");
		const [result] = workflowResults(s);
		assert.equal(result!.error, true);
		assert.match(result!.text, /^Workflow failed[^]*Error: nope\n {4}at .*workflow\.ts:1:/);
	});

	test("a workflow saved during a turn is a tool from the next turn, and withdrawn when deleted", async () => {
		const s = await newSession(idIn("B", "workflow"));
		const file = join(repo, ".pi", "workflows", "double.ts");
		respond(call("write", { path: ".pi/workflows/double.ts", content: double }), call("double", { n: "21" }), call("workflow", { code: "return await workflows.double({ n: 4 });", budget: 0.1 }), fauxAssistantMessage("done"));
		await s.prompt("go");
		const r = results(s);
		assert.equal(r[1]!.tool, "double");
		assert.equal(r[1]!.error, false, r[1]!.text);
		assert.match(r[1]!.text, /^Workflow double completed[^]*\n\ndouble: 42$/);
		assert.match(r[2]!.text, /\n\ndouble: 8$/);
		rmSync(file);
		respond(fauxAssistantMessage("ok"));
		await s.prompt("again");
		assert.equal(s.getActiveToolNames().includes("double"), false);
	});

	test("a hyphenated name is a tool; a broken file is told to the model once with its problem, the others load; told again when it breaks again (2026-11-23)", async () => {
		const s = await newSession(idIn("B", "workflow"));
		const seen: string[] = [];
		const look = (then: FauxResponseStep): FauxResponseStep => (context, ...rest) => {
			seen.push(JSON.stringify(context.messages));
			return typeof then === "function" ? then(context, ...rest) : then;
		};
		const told = (text: string) => text.split("Saved workflows that cannot be used").length - 1;
		respond(
			call("write", { path: ".pi/workflows/design-rollout.ts", content: double }),
			call("write", { path: ".pi/workflows/broken.ts", content: "export const meta = {;\n" }),
			look(call("design-rollout", { n: 21 })),
			fauxAssistantMessage("done"),
		);
		await s.prompt("go");
		const rollout = results(s).find((r) => r.tool === "design-rollout")!;
		assert.equal(rollout.error, false, rollout.text);
		assert.match(rollout.text, /\n\ndouble: 42$/);
		assert.equal(told(seen[0]!), 1, "the problem reached the model in the same turn");
		assert.match(seen[0]!, /broken\.ts: [^"]*Unexpected token/);
		assert.doesNotMatch(seen[0]!, /design-rollout\.ts: /);

		respond(look(fauxAssistantMessage("ok")));
		await s.prompt("again");
		assert.equal(told(seen.at(-1)!), 1, "not told again while unchanged");

		writeFileSync(join(repo, ".pi", "workflows", "broken.ts"), double);
		respond(look(fauxAssistantMessage("ok")));
		await s.prompt("fixed");
		assert.equal(s.getActiveToolNames().includes("broken"), true);
		assert.equal(told(seen.at(-1)!), 1);

		writeFileSync(join(repo, ".pi", "workflows", "broken.ts"), "export default async function () {}\n");
		rmSync(join(repo, ".pi", "workflows", "design-rollout.ts"));
		respond(look(fauxAssistantMessage("ok")));
		await s.prompt("broken again");
		assert.equal(told(seen.at(-1)!), 2, "broken again after a fix: told again");
		assert.match(seen.at(-1)!, /broken\.ts: no `export const meta/);
		assert.equal(s.getActiveToolNames().includes("broken"), false);
		assert.equal(s.getActiveToolNames().includes("design-rollout"), false, "a removed file's tool is withdrawn");
	});

	test("a problem present when the session starts is told with its first prompt", async () => {
		mkdirSync(join(repo, ".pi", "workflows"), { recursive: true });
		writeFileSync(join(repo, ".pi", "workflows", "bad.name.ts"), double);
		const s = await newSession(idIn("B", "workflow"));
		let seen = "";
		respond((context) => {
			seen = JSON.stringify(context.messages);
			return fauxAssistantMessage("ok");
		});
		await s.prompt("go");
		assert.match(seen, /Saved workflows that cannot be used[^"]*bad\.name\.ts: the file name must be a tool name/);
	});

	test("a saved workflow built with sh takes hostile arguments as literal text, also in a later session", async () => {
		const greet = 'export const meta = { description: "Print a greeting.", budget: 0.01, parameters: { type: "object", properties: { who: { type: "string" }, times: { type: "integer", default: 1 } }, required: ["who"] } };\nexport default async function ({ who, times = 1 }) {\n  const r = await shell(sh`for i in $(seq 1 ${times}); do printf \'hi <%s>\\n\' ${who}; done`);\n  return r.output.trimEnd();\n}\n';
		const hostile = "x'; touch pwned; echo '$(touch pwned2)`touch pwned3`\nnext line";
		const s = await newSession(idIn("B", "workflow"));
		respond(call("write", { path: ".pi/workflows/greet.ts", content: greet }), call("greet", { who: hostile, times: 2 }), fauxAssistantMessage("done"));
		await s.prompt("go");
		const greeted = results(s)[1]!;
		assert.equal(greeted.error, false, greeted.text);
		assert.equal(greeted.text.split("\n\n").at(-1), `hi <${hostile}>\nhi <${hostile}>`);
		for (const file of ["pwned", "pwned2", "pwned3"]) assert.equal(existsSync(join(repo, file)), false, file);
		const later = await newSession(idIn("B", "workflow", "0190b000-0000-7000-8000-"));
		respond(call("greet", { who: "again" }), fauxAssistantMessage("ok"));
		await later.prompt("go");
		assert.match(results(later)[0]!.text, /hi <again>$/);
	});

	test("arm A of workflow sees neither the tool nor saved project workflows; fix_loop follows its own experiment", async () => {
		mkdirSync(join(repo, ".pi", "workflows"), { recursive: true });
		writeFileSync(join(repo, ".pi", "workflows", "double.ts"), double);
		let id = "";
		for (let i = 0; ; i++) {
			id = `0190e000-0000-7000-8000-${String(i).padStart(12, "0")}`;
			if (hashArm(id, "workflow") === "A" && hashArm(id, "fix-loop") === "B") break;
		}
		const a = await newSession(id);
		respond(fauxAssistantMessage("ok"));
		await a.prompt("go");
		const active = a.getActiveToolNames();
		assert.equal(active.includes("workflow"), false);
		assert.equal(active.includes("double"), false);
		assert.equal(active.includes("fix_loop"), true);
		const b = await newSession(idIn("B", "workflow"));
		respond(fauxAssistantMessage("ok"));
		await b.prompt("go");
		assert.equal(b.getActiveToolNames().includes("double"), true);
	});
});

describe("sh", () => {
	const tag = (strings: TemplateStringsArray, ...values: unknown[]) => sh(strings, ...values);

	test("every hostile value arrives as one literal argument", async () => {
		const values = ["; rm -rf /tmp/never", "$(id)", "`id`", "a'b\"c", "line1\nline2", "--help", "*", "$HOME", "", " spaced  out ", "\\n"];
		for (const value of values) {
			const out = await runShell(tag`printf '[%s]' ${value}`, { cwd: dir });
			assert.equal(out.output, `[${value}]`, JSON.stringify(value));
		}
		assert.equal((await runShell(tag`printf '<%s>' ${["a b", 2, "c"]}`, { cwd: dir })).output, "<a b><2><c>", "arrays: one word per element");
		assert.equal((await runShell(tag`printf '%s\n' ${-1.5}`, { cwd: dir })).output, "-1.5\n", "the template is raw: backslashes stay shell escapes");
	});

	test("values inside quotes, NUL, other types and calls without a template are refused", () => {
		assert.throws(() => tag`echo '${"x"}'`, /value 1 stands inside single quotes/);
		assert.throws(() => tag`echo "it's ${"x"}"`, /value 1 stands inside double quotes/);
		assert.equal(tag`echo \'${"x"}`, "echo \\''x'", "an escaped quote opens nothing");
		assert.equal(tag`echo "a" ${"x"} 'b'`, "echo \"a\" 'x' 'b'");
		assert.throws(() => tag`echo ${"a\0b"}`, /NUL/);
		assert.throws(() => tag`echo ${Number.NaN}`, /finite number/);
		assert.throws(() => tag`echo ${{}}`, /must be a string, a number or an array/);
		assert.throws(() => tag`echo ${null}`, /got null/);
		assert.throws(() => (sh as unknown as (s: string) => string)("echo hi"), /template tag/);
	});
});
