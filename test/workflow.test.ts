// The workflow runtime against real git repositories, real child sessions and a faux model: the
// script API (api.d.ts), its errors, llm() with schemas, retries and the cache, budgets, abort,
// in-process delegates (also in parallel), saved workflows and the fix_loop workflow. delegate() through
// t3 and the child side of the delegation protocol: test/delegation.test.ts.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import type { AssistantMessage, Context, JsonObject } from "@earendil-works/pi-ai";
import { type FauxResponseStep, fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { ModelRuntime, sessionShellEnv } from "@earendil-works/pi-coding-agent";
import { compile, evaluate, inlineModule, scriptStack } from "../extensions/workflow/compile.ts";
import { HARNESS_WORKFLOWS, loadWorkflows, metaProblem, savedRun, type SavedWorkflow, workspaceOf } from "../extensions/workflow/library.ts";

import { readJournal } from "../extensions/workflow/journal.ts";
import { phaseStatus, renderWorkflow } from "../extensions/workflow/render.ts";
import { INLINE_FILE, type RunEnv, resumeWorkflow, runWorkflow, type WorkflowDetails } from "../extensions/workflow/run.ts";
import { scratchDir } from "../extensions/bash/scratch.ts";
import { steerRun } from "../extensions/workflow/steer.ts";
import { priced } from "./priced.ts";

let faux: ReturnType<typeof registerFauxProvider>;
let runtime: ModelRuntime;
let dir: string;
let repo: string;
const MODEL = "faux/faux-1";

before(async () => {
	faux = registerFauxProvider({ models: [{ id: "faux-1" }] });
	const scratch = mkdtempSync(join(tmpdir(), "workflow-runtime-"));
	runtime = await ModelRuntime.create({ authPath: join(scratch, "auth.json"), modelsPath: null });
	runtime.registerProvider("faux", {
		baseUrl: "http://localhost:0",
		apiKey: "faux",
		api: faux.api,
		models: [{ id: "faux-1", name: "Faux", api: faux.api, reasoning: false, input: ["text"], cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 }, contextWindow: 200_000, maxTokens: 8000 }],
	});
});
after(() => faux.unregister());

const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" }).toString();
const real = () => realpathSync(repo);

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "workflow-"));
	repo = join(dir, "repo");
	mkdirSync(join(repo, "src"), { recursive: true });
	writeFileSync(join(repo, "src", "calc.mjs"), BROKEN);
	writeFileSync(join(repo, "check.mjs"), 'import { add } from "./src/calc.mjs";\nif (add(2, 3) !== 5) { console.error(`add(2, 3) = ${add(2, 3)}, expected 5`); process.exit(1); }\nconsole.log("ok");\n');
	writeFileSync(join(repo, "README.md"), "committed\n");
	git("init", "-q");
	git("-c", "user.email=t@t", "-c", "user.name=t", "add", ".");
	git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
	faux.setResponses([]);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const BROKEN = "export const add = (a, b) => a - b;\n";
const FIXED = "export const add = (a, b) => a + b;\n";

const env = (extra: Partial<RunEnv> = {}): RunEnv => ({
	cwd: repo,
	runtime,
	agentDir: join(dir, "agent"),
	llmCache: new Map(),
	sessionDir: join(dir, "sessions"),
	parentSessionFile: join(dir, "sessions", "2026-11-13T10-00-00-000Z_parent-1.jsonl"),
	...extra,
});
const inline = (code: string) => ({ source: code, filename: INLINE_FILE, inline: true });
const run = (code: string, budget = 1, extra: Partial<RunEnv> = {}) => runWorkflow(inline(code), budget, env(extra));
const respond = (...steps: FauxResponseStep[]) => faux.setResponses(steps);
const say = (text: string) => fauxAssistantMessage(text);
const tool = (name: string, args: JsonObject) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
/** The text of a transcript context, for matching what a request saw. */
const seen = (context: unknown) => JSON.stringify(context);

describe("scripts", () => {
	test("TypeScript runs; a string comes back verbatim, data as YAML; `ok: false` marks the goal missed", async () => {
		const text = await run("const n: number = await Promise.resolve(2);\ninterface X { a: string }\nreturn `n=${n as number}`;");
		assert.equal(text.details.status, "completed");
		assert.equal(text.details.ok, true);
		assert.match(text.text, /^Workflow completed · [\d.]+ s · \$0\.0000 of \$1\.00 · 0 llm calls · 0 delegate runs · run \d{8}-\d{6}-[0-9a-f]{6}\n\nn=2$/);
		assert.match(text.details.journal, new RegExp(`/agent/workflows/${text.details.id}/journal\\.jsonl$`));
		const data = await run('return { ok: false, items: ["a", "b"], diff: "line 1\\nline 2" };');
		assert.equal(data.details.status, "completed");
		assert.equal(data.details.ok, false);
		assert.match(data.text, /\nok: false\nitems:\n {2}- a\n {2}- b\ndiff: \|-?\n {2}line 1\n {2}line 2$/);
		const nothing = await run("log('only a log line');");
		assert.match(nothing.text, /^Workflow completed[^\n]*$/, "no value, no body; logs only show on failure");
	});

	test("a thrown error fails the run with the script's own line numbers and the last log lines", async () => {
		const { text, details } = await run("console.log('first', { a: 1 });\nlog('second');\nconst f = () => {\n  throw new TypeError('bad thing');\n};\nf();");
		assert.equal(details.status, "failed");
		assert.equal(details.ok, false);
		assert.match(details.error!, /^TypeError: bad thing\n {4}at f \(workflow\.ts:4:\d+\)\n {4}at .*workflow\.ts:6:\d+/);
		assert.match(text, /Last log lines:\nfirst a: 1\nsecond$/);
	});

	test("syntax errors, imports and Node globals: the script sees only its API", async () => {
		const syntax = await run("const = 1;");
		assert.equal(syntax.details.status, "failed");
		assert.match(syntax.details.error!, /^SyntaxError: workflow\.ts:1:\d+: Unexpected token/);
		const imported = await run('import { readFileSync } from "node:fs";\nreturn readFileSync("x");');
		assert.equal(imported.details.status, "failed");
		assert.match(imported.details.error!, /'import' and 'export' may only appear at the top level/, "inline code is a function body");
		assert.throws(() => evaluate(compile('import { readFileSync } from "node:fs";\nexport default async function () { return readFileSync; }', "m.ts"), "m.ts", {}), /cannot import modules \("node:fs"\)/);
		const globals = await run("return [typeof require === 'function' ? 'guarded' : 'none', typeof fetch, typeof llm, typeof setTimeout, typeof cwd, typeof env].join(',');");
		assert.equal(globals.text.split("\n\n")[1], "guarded,undefined,function,function,string,object");
		assert.throws(() => evaluate(compile('import { x } from "./helper";\nexport default async function () { return x; }', "m.ts"), "m.ts", {}), /cannot import modules \("\.\/helper"\); use tools, shell, llm, delegate and workflows instead/);
		for (const code of ["return process.env.PI_SCRATCH;", "return globalThis.process.cwd();", "return typeof process;"]) {
			const failed = await run(code);
			assert.equal(failed.details.status, "failed", code);
			assert.match(failed.details.error!, /^ReferenceError: process is not available in workflow scripts: read the session's PI_\* variables from `env` \(env\.PI_SCRATCH\), run commands with shell\(\)\n {4}at .*workflow\.ts:1:/, code);
		}
	});

	test("compile keeps lines; evaluate refuses modules without a default function; scriptStack keeps script frames only", async () => {
		const thrower = evaluate(compile(inlineModule("const a: string = 'x';\ninterface I { b: number }\n\nthrow new Error(a);"), "inline.ts"), "inline.ts", {});
		await assert.rejects(thrower.run(), (error: Error) => /inline\.ts:4:/.test(error.stack ?? ""));
		assert.throws(() => evaluate(compile("export const meta = 1;", "m.ts"), "m.ts", {}), /m\.ts has no default export function/);
		const module = evaluate(compile("export const meta = { a: 1 };\nexport default async function (input: number) { return input * 2; }", "m.ts"), "m.ts", {});
		assert.deepEqual({ ...(module.meta as object) }, { a: 1 });
		assert.equal(scriptStack("plain", "x.ts"), "plain");
		assert.equal(scriptStack(new RangeError("r"), "x.ts"), "RangeError: r", "host frames are dropped");
		assert.throws(() => evaluate(compile("while (true) {}\nexport default async function () {}", "loop.ts"), "loop.ts", {}), /timed out/);
	});

	test("shell: exit codes without rejecting, cwd, timeouts and invalid arguments", async () => {
		const { text } = await run(
			"const a = await shell('echo out; echo err >&2; exit 3');\nconst b = await shell('pwd', { cwd: 'src' });\nconst c = await shell('sleep 5', { timeoutSeconds: 0.2 });\nreturn JSON.stringify([a, b.output.trim().endsWith('/src'), c.timedOut, c.exitCode]);",
		);
		assert.equal(text.split("\n\n")[1], JSON.stringify([{ exitCode: 3, output: "out\nerr\n", timedOut: false }, true, true, null]));
		const bad = await run("await shell('');");
		assert.match(bad.details.error!, /command must be a non-empty string/);
	});

	test("map: limits concurrency, keeps order; a failing item does not stop the others, then one MapError names every failed item", async () => {
		const { text } = await run(
			"let active = 0, peak = 0;\nconst out = await map([1, 2, 3, 4, 5, 6, 7], async (n) => { active++; peak = Math.max(peak, active); await new Promise((r) => setTimeout(r, 20)); active--; return n * 10; }, { concurrency: 3 });\nreturn JSON.stringify({ out, peak });",
		);
		assert.deepEqual(JSON.parse(text.split("\n\n")[1]!), { out: [10, 20, 30, 40, 50, 60, 70], peak: 3 });
		const failing = await run(
			"const started: number[] = [];\ntry {\n  await map([0, 1, 2, 3, 4, 5], async (n) => { started.push(n); await new Promise((r) => setTimeout(r, n === 1 ? 5 : 30)); if (n === 1 || n === 4) throw new Error(`item ${n} broke`); return n; }, { concurrency: 2 });\n} catch (e) { const m = e as Error & { failed: number[]; results: unknown[]; errors: Error[] }; return JSON.stringify({ name: m.name, failed: m.failed, results: m.results, errors: m.errors.map((x) => x.message), started: started.length, message: m.message }); }",
		);
		const caught = JSON.parse(failing.text.split("\n\n")[1]!);
		assert.equal(caught.name, "MapError");
		assert.deepEqual(caught.failed, [1, 4]);
		assert.equal(caught.started, 6, "every item ran after the first failure");
		assert.deepEqual(caught.results, [0, null, 2, 3, null, 5], "the finished items' results (JSON shows the failed ones' undefined as null)");
		assert.deepEqual(caught.errors, ["item 1 broke", "item 4 broke"]);
		assert.match(caught.message, /^map: 2 of 6 items failed; the other 4 finished \(their results are recorded\)\.\n- items\[1\]: item 1 broke\n- items\[4\]: item 4 broke\nA resume \(workflow \{ resume: "<id>" \}\) runs only the failed agent and llm calls again/);
		// Uncaught, the run fails with that message.
		const uncaught = await run("await map([1, 2], async (n) => { if (n === 2) throw new Error('two'); return n; });\nreturn 'never';");
		assert.equal(uncaught.details.status, "failed");
		assert.match(uncaught.details.error!, /map: 1 of 2 items failed[\s\S]*items\[1\]: two/);
		const bad = await run("await map([1], async (n) => n, { concurrency: 0 });");
		assert.match(bad.details.error!, /concurrency must be a positive integer/);
		const badSettle = await run("await map([1], async (n) => n, { settle: 'yes' } as never);");
		assert.match(badSettle.details.error!, /settle must be a boolean/);
	});

	test("map with settle: never throws for an item; each item's value or error, in order", async () => {
		const { text, details } = await run(
			"const out = await map([1, 2, 3], async (n) => { if (n === 2) throw new Error('two'); return n * 10; }, { settle: true });\nreturn JSON.stringify(out.map((o) => (o.ok ? { ok: true, value: o.value } : { ok: false, message: o.error.message })));",
		);
		assert.equal(details.status, "completed", details.error);
		assert.deepEqual(JSON.parse(text.split("\n\n")[1]!), [{ ok: true, value: 10 }, { ok: false, message: "two" }, { ok: true, value: 30 }]);
	});

	test("map: a stop ends it at once, also with settle; items not started yet never start", async () => {
		const controller = new AbortController();
		const started: number[] = [];
		const pending = run(
			"await map([0, 1, 2, 3, 4, 5], async (n) => { await shell(`echo ${n} >> started; sleep 1`); return n; }, { concurrency: 2, settle: true });\nreturn 'never';",
			1,
			{ signal: controller.signal },
		);
		// Stop once both first items run: a fixed delay raced the run's start on a loaded machine.
		const startedCount = () => (existsSync(join(repo, "started")) ? readFileSync(join(repo, "started"), "utf8").split("\n").filter(Boolean).length : 0);
		for (const deadline = Date.now() + 10_000; startedCount() < 2 && Date.now() < deadline; ) await new Promise((r) => setTimeout(r, 20));
		controller.abort(new Error("stop now"));
		const { details } = await pending;
		assert.equal(details.status, "aborted");
		started.push(...readFileSync(join(repo, "started"), "utf8").split("\n").filter(Boolean).map(Number));
		assert.deepEqual(started.sort(), [0, 1], "only the first two started");
	});

	describe("the report tells what the run wrote from what others changed meanwhile", () => {
		// `rm "$f"ME.md` changes README.md without naming it, as another agent's edit would.
		const OTHERS_DELETE_README = "await shell('f=READ; rm \"$f\"ME.md');\n";

		test("a read-only delegate is not blamed for a deletion that is not its work", async () => {
			respond(say("nothing to change"));
			const { text, details } = await run(`${OTHERS_DELETE_README}const r = await delegate({ target: { model: 'faux/faux-1' }, tools: ['read'] }).run('look');\nreturn JSON.stringify(r.wrote);`);
			assert.equal(details.status, "completed", details.error);
			assert.deepEqual(details.changedFiles, []);
			assert.deepEqual(details.othersChangedFiles, [join(real(), "README.md")]);
			assert.doesNotMatch(text, /Written by this run/);
			assert.match(text, /\nChanged by others meanwhile \(not this run; do not restore or revert\): README\.md\n/);
			assert.equal(text.split("\n\n").at(-1), "[]", "the child's own wrote is empty");
		});

		test("own writes and other changes are listed apart; a file both touched counts as written", async () => {
			const { text, details } = await run(`${OTHERS_DELETE_README}await shell('echo new > notes.txt && echo mine > src/calc.mjs');\nreturn 'ok';`);
			assert.equal(details.status, "completed", details.error);
			assert.deepEqual(details.changedFiles, [join(real(), "notes.txt"), join(real(), "src", "calc.mjs")]);
			assert.deepEqual(details.othersChangedFiles, [join(real(), "README.md")]);
			assert.match(text, /\nWritten by this run: notes\.txt, src\/calc\.mjs\nChanged by others meanwhile \(not this run; do not restore or revert\): README\.md\n/);
			// Someone else also changed a file the run wrote: it stays the run's, never in the others list.
			writeFileSync(join(repo, "notes.txt"), "someone else first\n");
			const both = await run("await shell('echo mine >> notes.txt');\nreturn 'ok';");
			assert.deepEqual(both.details.changedFiles, [join(real(), "notes.txt")]);
			assert.deepEqual(both.details.othersChangedFiles, []);
		});

		test("a failing command's writes count; a command that names nothing leaves the change to others; no change, no lines", async () => {
			const failing = await run("const r = await shell('echo x > failed.txt; exit 3');\nreturn r.exitCode;");
			assert.deepEqual(failing.details.changedFiles, [join(real(), "failed.txt")]);
			const unnamed = await run("await shell('f=fail; echo y > \"$f\"ed.txt');\nreturn 'ok';");
			assert.deepEqual(unnamed.details.changedFiles, []);
			assert.deepEqual(unnamed.details.othersChangedFiles, [join(real(), "failed.txt")]);
			rmSync(join(repo, "failed.txt"));
			const quiet = await run("await shell('echo nothing');\nreturn 'ok';");
			assert.deepEqual([quiet.details.changedFiles, quiet.details.othersChangedFiles], [[], []]);
			assert.doesNotMatch(quiet.text, /Written by|Changed by others/);
		});

		test("a delegate's own writes (also outside the tree, as in a worktree) are the run's, never the others'", async () => {
			const away = join(dir, "other-checkout");
			mkdirSync(away);
			respond(tool("write", { path: join(away, "made.txt"), content: "x\n" }), tool("write", { path: "src/calc.mjs", content: FIXED }), say("done"));
			const { text, details } = await run(`${OTHERS_DELETE_README}await delegate({ target: { model: 'faux/faux-1' } }).run('write');\nreturn 'ok';`);
			assert.equal(details.status, "completed", details.error);
			assert.deepEqual(details.changedFiles, [join(realpathSync(away), "made.txt"), join(real(), "src", "calc.mjs")].sort());
			assert.deepEqual(details.othersChangedFiles, [join(real(), "README.md")]);
			assert.match(text, /Written by this run: \.\.\/other-checkout\/made\.txt, src\/calc\.mjs\nChanged by others meanwhile .*: README\.md\n/);
		});
	});

	test("abort stops a running command at once and reports aborted", async () => {
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 100);
		const started = Date.now();
		const { details } = await run("await shell('sleep 10');\nreturn 'never';", 1, { signal: controller.signal });
		assert.ok(Date.now() - started < 5000);
		assert.equal(details.status, "aborted");
		assert.equal(details.ok, false);
	});

	test("changes(): the files changed since the run started and their diff; changedFiles for the metrics", async () => {
		writeFileSync(join(repo, "README.md"), "user's edit before the run\n");
		const { text, details } = await run("await shell('echo new > notes.txt && echo changed > src/calc.mjs');\nconst c = await changes();\nreturn c.files.join(',') + '\\n' + c.diff;");
		assert.equal(details.status, "completed");
		assert.match(text, /\n\nnotes\.txt,src\/calc\.mjs\n/);
		assert.match(text, /\+\+\+ b\/src\/calc\.mjs\n@@ -1,1 \+1,1 @@\n-export const add = \(a, b\) => a - b;\n\+changed/);
		assert.doesNotMatch(text, /README/, "changes before the run are not the run's");
		assert.deepEqual(details.changedFiles, [join(real(), "notes.txt"), join(real(), "src", "calc.mjs")]);
		assert.match(text, /\nWritten by this run: notes\.txt, src\/calc\.mjs\n/);
		assert.deepEqual(details.othersChangedFiles, []);
		assert.doesNotMatch(text, /Changed by others/);
		const outside = mkdtempSync(join(tmpdir(), "no-git-"));
		const noGit = await run("return await changes();", 1, { cwd: outside });
		assert.match(noGit.details.error!, /changes\(\) needs a git repository/);
		rmSync(outside, { recursive: true, force: true });
	});

	test("long reports are cut and kept in a file", async () => {
		const { text, details } = await run("return Array.from({ length: 2000 }, (_, i) => `line ${i}`).join('\\n');");
		assert.match(text, /\[cut; the full report is in .*\]$/);
		assert.match(readFileSync(details.outputFile!, "utf8"), /line 1999$/);
	});

	test("tools are only available in a session; budgets must be positive", async () => {
		const { details } = await run("await tools.read({ path: 'README.md' });");
		assert.match(details.error!, /tools are only available in a session/);
		await assert.rejects(runWorkflow(inline("return 1;"), 0, env()), /budget must be a positive number/);
	});
});

describe("the session's environment: shell() and env", () => {
	const ids: string[] = [];
	after(() => {
		for (const id of ids) rmSync(scratchDir(id), { recursive: true, force: true });
	});
	/** A run in session `name`: its id, and Pi's shell environment of it (sessionShellEnv). */
	const session = (name: string): Partial<RunEnv> => {
		const id = `wf-env-${process.pid}-${name}`;
		ids.push(id);
		return { sessionId: id, shellEnv: { ...sessionShellEnv(), PI_SESSION_ID: id, PI_PROVIDER: "faux", PI_MODEL: "faux-1" } };
	};
	const value = (text: string) => JSON.parse(text.split("\n\n").at(-1)!);
	/** Sets process.env entries for the duration of `fn` (Pi runs inside another session's shell). */
	const outer = async <T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> => {
		const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
		Object.assign(process.env, vars);
		try {
			return await fn();
		} finally {
			for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	};

	test("shell() has the bash tool's environment, also with its cwd option; env holds its PI_* variables, frozen", async () => {
		const a = session("a");
		const { text, details } = await outer({ PI_SCRATCH: "/another-session", PI_SESSION_FILE: "/another.jsonl" }, () =>
			run(
				"await shell('echo brief > \"$PI_SCRATCH/brief.md\"');\nconst r = await shell('cat \"$PI_SCRATCH/brief.md\"; echo \"$PI_SCRATCH|$PI_SESSION_ID|$PI_MODEL|$PI_SESSION_FILE\"; git config core.fsmonitor; pwd', { cwd: 'src' });\nreturn JSON.stringify({ lines: r.output.trim().split('\\n'), env, frozen: Object.isFrozen(env), others: Object.keys(env).filter((k) => !k.startsWith('PI_')) });",
				1,
				a,
			),
		);
		assert.equal(details.status, "completed", details.error);
		const { lines, env: seen, frozen, others } = value(text);
		const scratch = scratchDir(a.sessionId!);
		assert.deepEqual(lines.slice(0, 3), ["brief", `${scratch}|${a.sessionId}|faux-1|`, "false"], "the file is in the session's scratch; another session's variables are gone; git without fsmonitor");
		assert.match(lines[3], /\/src$/);
		assert.equal(readFileSync(join(scratch, "brief.md"), "utf8"), "brief\n");
		assert.equal(seen.PI_SCRATCH, scratch);
		assert.equal(seen.PI_SESSION_ID, a.sessionId);
		assert.equal(seen.PI_MODEL, "faux-1");
		assert.equal(seen.PI_SESSION_FILE, undefined);
		assert.equal(frozen, true);
		assert.deepEqual(others, []);
		const write = await run("env.PI_SCRATCH = '/tmp';", 1, a);
		assert.match(write.details.error!, /^TypeError: Cannot assign to read only property 'PI_SCRATCH'/);
	});

	test("without a session: no session's variables, not even those Pi inherited from another session's shell", async () => {
		const { text, details } = await outer({ PI_SESSION_ID: "outer", PI_SCRATCH: "/outer", PI_SESSION_FILE: "/outer.jsonl" }, () =>
			run("const r = await shell('echo \"[$PI_SESSION_ID][$PI_SCRATCH][$PI_SESSION_FILE]\"');\nreturn JSON.stringify([env.PI_SESSION_ID ?? null, env.PI_SCRATCH ?? null, r.output]);"),
		);
		assert.equal(details.status, "completed", details.error);
		assert.deepEqual(value(text), [null, null, "[][][]\n"]);
	});

	test("a resume in another session keeps the scratch directory of the session that started the run", async () => {
		const a = session("starter");
		const b = session("resumer");
		const write = "await shell('echo from-a > \"$PI_SCRATCH/brief.md\"');\n";
		const first = await run(`${write}throw new Error('stop here');`, 1, a);
		assert.equal(first.details.status, "failed");
		const again = await resumeWorkflow(
			{ id: first.details.id, code: `${write}const r = await shell('cat "$PI_SCRATCH/brief.md"; echo "$PI_SESSION_ID"');\nreturn JSON.stringify([env.PI_SCRATCH, env.PI_SESSION_ID, r.output]);` },
			env(b),
		);
		assert.equal(again.details.status, "completed", again.details.error);
		assert.equal(again.details.replayedCalls, 1, "the write was not repeated: its file is where the run left it");
		assert.deepEqual(value(again.text), [scratchDir(a.sessionId!), b.sessionId, `from-a\n${b.sessionId}\n`], "the resuming session runs the commands, in the starter's scratch");
		assert.equal(existsSync(join(scratchDir(b.sessionId!), "brief.md")), false);
		rmSync(scratchDir(a.sessionId!), { recursive: true, force: true });
		const reaped = await resumeWorkflow({ id: first.details.id, code: "return (await shell('test -d \"$PI_SCRATCH\" && echo there')).output;" }, env(b));
		assert.equal(reaped.text.split("\n\n").at(-1), "there\n", "a reaped scratch directory is made again");
	});

	test("saved workflows: as a run of their own and as workflows.*, the session's environment", async () => {
		const c = session("saved");
		const folder = join(dir, "saved");
		mkdirSync(folder);
		writeFileSync(
			join(folder, "scratch_path.ts"),
			'export const meta: WorkflowMeta = { description: "Where the scratch is.", parameters: { type: "object", properties: {} }, budget: 0.1 };\nexport default async function () {\n  return (await shell(\'echo "$PI_SCRATCH"\')).output.trim() + "|" + env.PI_SCRATCH;\n}\n',
		);
		const library = () => loadWorkflows(repo, [folder]);
		const saved = library().workflows.get("scratch_path")!;
		const start = await savedRun(saved, {}, repo);
		const own = await runWorkflow(start.entry, start.budget, env({ cwd: start.cwd, ...c }));
		const nested = await run("return await workflows.scratch_path({});", 1, { library, ...c });
		const expected = `${scratchDir(c.sessionId!)}|${scratchDir(c.sessionId!)}`;
		assert.equal(own.text.split("\n\n").at(-1), expected, own.details.error);
		assert.equal(nested.text.split("\n\n").at(-1), expected, nested.details.error);
	});
});

describe("llm()", () => {
	test("text answers; the session cache answers repeated input, cache: false asks again", async () => {
		const prompts: string[] = [];
		const answer = (text: string) => (context: unknown) => {
			prompts.push(seen(context));
			return say(text);
		};
		respond(answer("Paris"), answer("Lyon"), answer("Nice"));
		const shared = env();
		const first = await runWorkflow(inline("const a = await llm('Capital of France?', { model: 'faux/faux-1', system: 'Be terse.' });\nconst b = await llm('Capital of France?', { model: 'faux/faux-1', system: 'Be terse.' });\nreturn a + ' ' + b;"), 1, shared);
		assert.equal(first.text.split("\n\n")[1], "Paris Paris");
		assert.equal(first.details.llmCalls, 2);
		assert.equal(first.details.cachedCalls, 1);
		assert.match(prompts[0]!, /Be terse\./);
		assert.match(prompts[0]!, /Capital of France\?/);
		assert.ok(first.usage && first.usage.output > 0, "llm() usage is reported for the metrics");
		// A second run in the same session: the unchanged call is cached, a changed one asks.
		const second = await runWorkflow(inline("return [await llm('Capital of France?', { model: 'faux/faux-1', system: 'Be terse.' }), await llm('Second city?', { model: 'faux/faux-1' }), await llm('Second city?', { model: 'faux/faux-1', cache: false })].join(' ');"), 1, shared);
		assert.equal(second.text.split("\n\n")[1], "Paris Lyon Nice");
		assert.equal(second.details.cachedCalls, 1);
		assert.equal(prompts.length, 3);
		assert.match(second.text, /3 llm calls \(1 cached\)/);
	});

	test("schema answers are validated and coerced; missing or invalid calls are sent back with the problem", async () => {
		const contexts: string[] = [];
		const step = (message: AssistantMessage) => (context: unknown) => {
			contexts.push(seen(context));
			return message;
		};
		respond(
			step(say("I think it is positive.")),
			step(tool("respond", { label: "maybe", score: 1 })),
			step(tool("respond", { label: "positive", score: "0.9" })),
		);
		const schema = '{ type: "object", properties: { label: { type: "string", enum: ["positive", "negative"] }, score: { type: "number" } }, required: ["label", "score"] }';
		const { text, details } = await run(`const r = await llm('Classify: great product', { model: 'faux/faux-1', schema: ${schema} });\nreturn JSON.stringify(r);`);
		assert.equal(details.status, "completed", details.error);
		assert.deepEqual(JSON.parse(text.split("\n\n")[1]!), { label: "positive", score: 0.9 });
		assert.match(contexts[0]!, /Answer only by calling the respond tool/);
		assert.match(contexts[1]!, /Answer by calling the respond tool/);
		assert.match(contexts[2]!, /label.*must be equal to one of the allowed values|label/);
		assert.match(contexts[2]!, /"isError":true/);
	});

	test("three invalid answers fail the call with the last problem", async () => {
		respond(say("no"), say("still no"), say("never"));
		const { details } = await run("await llm('x', { model: 'faux/faux-1', schema: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] } });");
		assert.equal(details.status, "failed");
		assert.match(details.error!, /no valid respond call after 3 attempts; last problem: no respond tool call/);
		assert.equal(details.llmCalls, 1);
	});

	test("llm() retries transient network errors before succeeding", async () => {
		respond(fauxAssistantMessage([], { stopReason: "error", errorMessage: "read ECONNRESET" }), say("Recovered"));
		const { text, details } = await run("return await llm('hello', { model: 'faux/faux-1', cache: false });");
		assert.equal(details.status, "completed", details.error);
		assert.equal(text.split("\n\n")[1], "Recovered");
	});

	test("llm() prompts for final answer when thinking finished without text", async () => {
		respond(fauxAssistantMessage({ type: "thinking", thinking: "My deep legal thoughts" }), say("Here is the final report"));
		const { text, details } = await run("return await llm('review', { model: 'faux/faux-1', cache: false });");
		assert.equal(details.status, "completed", details.error);
		assert.equal(text.split("\n\n")[1], "Here is the final report");
	});

	test("invalid options and models fail before any request", async () => {
		const before = faux.state.callCount;
		for (const [code, error] of [
			["await llm('')", /prompt must be a non-empty string/],
			["await llm('x', { modle: 'a' })", /unknown option modle/],
			["await llm('x', { schema: { type: 'string' } })", /schema must be a JSON Schema of an object/],
			["await llm('x', { thinking: 'huge', model: 'faux/faux-1' })", /thinking must be one of off, minimal, low, medium, high/],
			["await llm('x', { model: 'faux/none' })", /unknown model faux\/none/],
			["await llm('x', { model: 'nope' })", /model must be "provider\/id"/],
		] as const) {
			const { details } = await run(code);
			assert.match(details.error!, error, code);
		}
		assert.equal(faux.state.callCount, before);
	});

	test("an exhausted budget aborts the run: calls in flight stop, no new ones start", async () => {
		respond(...Array.from({ length: 20 }, (_, i) => say(`answer ${i}`)));
		const before = faux.state.callCount;
		const updates: WorkflowDetails[] = [];
		const { text, details } = await run(
			"const out = await map(Array.from({ length: 20 }, (_, i) => i), (i) => llm(`item ${i}`, { model: 'faux/faux-1' }), { concurrency: 2 });\nreturn out.length;",
			0.25,
			{ runtime: priced(runtime, 0.1), onUpdate: (d) => updates.push(d) },
		);
		assert.equal(details.status, "over budget");
		assert.equal(details.ok, false);
		assert.ok(details.cost > 0.25 && details.cost <= 0.45, `cost ${details.cost}`);
		assert.ok(faux.state.callCount - before <= 4, "at most the calls in flight when the budget ran out");
		assert.match(details.error!, /the budget of \$0\.25 is used up/);
		assert.match(text, /^Workflow over budget · [\d.]+ s · \$0\.\d+ of \$0\.25/);
		assert.ok(updates.some((u) => u.cost > 0), "progress reports the spending");
		const spentReadable = await run("return budget.limit + ' ' + budget.spent;", 0.5);
		assert.equal(spentReadable.text.split("\n\n")[1], "0.5 0");
	});
});

describe("delegate()", () => {
	test("a child session per agent, linked to the parent; runs continue one conversation; cost and runs counted", async () => {
		const contexts: string[] = [];
		respond(
			(context) => {
				contexts.push(seen(context));
				return say("first answer");
			},
			(context) => {
				contexts.push(seen(context));
				return say("second answer");
			},
		);
		const { text, details } = await run(
			"const a = delegate({ target: { model: 'faux/faux-1' }, system: 'You are a careful reviewer.', tools: ['read'] });\nconst one = await a.run('Look at README.md');\nconst two = await a.run('And again');\nreturn [one.text, two.text, typeof a.cost].join(' | ');",
		);
		assert.equal(details.status, "completed", details.error);
		assert.equal(text.split("\n\n").at(-1), "first answer | second answer | number");
		assert.equal(details.delegateRuns, 2);
		assert.equal(details.childSessions.length, 1);
		assert.match(contexts[0]!, /You are a careful reviewer\./);
		assert.match(contexts[1]!, /Look at README\.md.*first answer.*And again/, "the second run continues the conversation");
		const file = readFileSync(join(dir, "sessions", (await import("node:fs")).readdirSync(join(dir, "sessions")).find((f) => f.includes(details.childSessions[0]!))!), "utf8");
		const header = JSON.parse(file.split("\n")[0]!);
		assert.equal(header.parentSession, env().parentSessionFile);
	});

	test("an in-process delegate's bash has $PI_SCRATCH, its own session's, not the run's", async () => {
		let output = "";
		respond(tool("bash", { command: 'echo "scratch=$PI_SCRATCH id=$PI_SESSION_ID"' }), (context) => {
			output = seen(context);
			return say("done");
		});
		const parent = `wf-env-${process.pid}-parent`;
		const { text, details } = await run("await delegate({ target: { model: 'faux/faux-1' } }).run('where is your scratch?');\nreturn env.PI_SCRATCH;", 1, {
			runtime: priced(runtime, 0.01),
			sessionId: parent,
			shellEnv: { ...sessionShellEnv(), PI_SESSION_ID: parent },
		});
		const child = details.childSessions[0]!;
		after(() => {
			for (const id of [parent, child]) rmSync(scratchDir(id), { recursive: true, force: true });
		});
		assert.equal(details.status, "completed", details.error);
		assert.match(output, new RegExp(`scratch=${scratchDir(child).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} id=${child}`));
		assert.equal(text.split("\n\n").at(-1), scratchDir(parent));
		assert.notEqual(child, parent);
	});

	test("each run returns the files changed meanwhile and its cost", async () => {
		writeFileSync(join(repo, "README.md"), "user's uncommitted edit\n");
		let first = "";
		respond(
			(context) => {
				first = seen(context);
				return tool("bash", { command: "echo junk > new.txt" });
			},
			tool("write", { path: "src/calc.mjs", content: FIXED }),
			say("done"),
			say("nothing to do"),
		);
		const { text, details } = await run(
			"const a = delegate({ target: { model: 'faux/faux-1' } });\nconst r = await a.run('fix src: change only src');\nconst again = await a.run('anything else?');\nreturn JSON.stringify({ r, again, total: a.cost });",
			1,
			{ runtime: priced(runtime, 0.01) },
		);
		assert.equal(details.status, "completed", details.error);
		const { r, again, total } = JSON.parse(text.split("\n\n").at(-1)!);
		assert.match(first, /fix src: change only src/);
		assert.equal(r.text, "done");
		assert.deepEqual(r.changed, ["new.txt", "src/calc.mjs"]);
		assert.deepEqual(again.changed, [], "the second run changed nothing");
		assert.equal(r.result, undefined, "no schema, no result");
		assert.ok(Math.abs(r.cost - 0.03) < 1e-9, `three responses: ${r.cost}`);
		assert.ok(Math.abs(again.cost - 0.01) < 1e-9, `one response: ${again.cost}`);
		assert.ok(Math.abs(total - 0.04) < 1e-9, "the handle's cost sums the runs");
		assert.ok(Math.abs(details.cost - 0.04) < 1e-9, "the runs' cost counts against the budget");
		assert.equal(r.sessionId, details.childSessions[0]);
		assert.equal(r.threadId, undefined, "no t3 thread in-process");
		assert.equal(readFileSync(join(repo, "README.md"), "utf8"), "user's uncommitted edit\n");
		assert.deepEqual(details.changedFiles, [join(real(), "new.txt"), join(real(), "src", "calc.mjs")]);
	});

	test("agents run in parallel in the same working tree", async () => {
		writeFileSync(join(repo, "a.txt"), "a\n");
		writeFileSync(join(repo, "b.txt"), "b\n");
		git("-c", "user.email=t@t", "-c", "user.name=t", "add", ".");
		git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "ab");
		let active = 0;
		let peak = 0;
		// Each agent writes its own file with bash (not refused, only checked afterwards), slowly.
		const step = async (context: unknown) => {
			const text = seen(context);
			const own = /change only (\w)\.txt/.exec(text)![1]!;
			if (text.includes('"role":"toolResult"')) return say(`${own} done`);
			active++;
			peak = Math.max(peak, active);
			await new Promise((r) => setTimeout(r, 150));
			active--;
			return tool("bash", { command: `echo changed > ${own}.txt` });
		};
		respond(step, step, step, step);
		const { text, details } = await run(
			"const out = await map(['a', 'b'], async (f) => (await delegate({ target: { model: 'faux/faux-1' } }).run(`change only ${f}.txt`)), { concurrency: 2 });\nreturn JSON.stringify(out);",
		);
		assert.equal(details.status, "completed", details.error);
		const out = JSON.parse(text.split("\n\n").at(-1)!) as { text: string; changed: string[] }[];
		assert.deepEqual(out.map((r) => r.text), ["a done", "b done"]);
		for (const r of out) assert.ok(r.changed.includes(`${r.text[0]}.txt`), "its own change is among the run's changes");
		assert.equal(peak, 2, "both ran at once");
		assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "changed\n");
		assert.equal(readFileSync(join(repo, "b.txt"), "utf8"), "changed\n");
		assert.equal(details.childSessions.length, 2);
	});

	test("invalid parameters fail at delegate(); outside a repository nothing is reported as changed; abort stops a running agent", async () => {
		for (const [code, error] of [
			["delegate({ files: ['x'] })", /unknown parameter files/],
			["delegate({ tools: 'read' })", /tools must be a non-empty array/],
			["delegate({ fork: true, system: 'x' })", /fork takes the source thread's provider, model, options, system prompt and tools: drop system/],
			["delegate({ forkThreadId: 't' })", /forkThreadId needs fork: true/],
			["delegate({ target: { model: 'faux/none' } })", /unknown model faux\/none/],
			["delegate({ colour: 1 })", /unknown parameter colour/],
			["delegate({ system: ' ' })", /system must be a non-empty string/],
			["delegate({ schema: { type: 'array' } })", /schema must be a JSON Schema of an object/],
			["delegate(5)", /params must be an object/],
			["await delegate({ target: { model: 'faux/faux-1' } }).run('')", /must be a non-empty string/],
		] as const) {
			const { details } = await run(code);
			assert.match(details.error!, error, code);
		}
		const outside = mkdtempSync(join(tmpdir(), "no-git-"));
		respond(tool("bash", { command: "echo x > made.txt" }), say("made"));
		const noGit = await run("return JSON.stringify(await delegate({ target: { model: 'faux/faux-1' } }).run('make it'));", 1, { cwd: outside, sessionDir: undefined });
		assert.equal(noGit.details.status, "completed", noGit.details.error);
		assert.deepEqual(JSON.parse(noGit.text.split("\n\n").at(-1)!).changed, []);
		rmSync(outside, { recursive: true, force: true });

		const controller = new AbortController();
		respond(tool("bash", { command: "sleep 10" }), say("never"));
		setTimeout(() => controller.abort(), 300);
		const started = Date.now();
		const aborted = await run("await delegate({ target: { model: 'faux/faux-1' } }).run('wait');", 1, { signal: controller.signal });
		assert.ok(Date.now() - started < 8000);
		assert.equal(aborted.details.status, "aborted");
	});
});

describe("models are checked against what their endpoint serves", () => {
	/**
	 * An Anthropic-style gateway as on 2026-11-14: GET /v1/models lists its aliases (`listing: false`:
	 * it has no listing), every message request answers 404 "model alias … is not configured".
	 */
	async function gateway(served: string[], listing = true) {
		const requests: string[] = [];
		const server = createServer((req, res) => {
			requests.push(`${req.method} ${req.url}`);
			req.resume();
			req.on("end", () => {
				const listed = listing && req.method === "GET" && req.url?.startsWith("/v1/models");
				res.writeHead(listed ? 200 : 404, { "content-type": "application/json" });
				res.end(JSON.stringify(listed ? { data: served.map((id) => ({ type: "model", id })), has_more: false, first_id: served[0], last_id: served.at(-1) } : { type: "error", error: { type: "not_found_error", message: "model alias 'gone-1' is not configured" } }));
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		// A runtime of its own: listings are cached per runtime.
		const gwRuntime = await ModelRuntime.create({ authPath: join(dir, "gw-auth.json"), modelsPath: null });
		const model = (id: string) => ({ id, name: id, api: "anthropic-messages", reasoning: false, input: ["text" as const], cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 8000 });
		gwRuntime.registerProvider("gw", { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, apiKey: "gw-key", api: "anthropic-messages", models: [model("served-1"), model("gone-1")] });
		const posts = () => requests.filter((r) => r.startsWith("POST")).length;
		const lists = () => requests.filter((r) => r.startsWith("GET /v1/models")).length;
		return { runtime: gwRuntime, requests, posts, lists, close: () => new Promise((resolve) => server.close(resolve)) };
	}

	test("an unknown model fails llm() and delegate() before any request, naming the models served; the listing is read once", async () => {
		const gw = await gateway(["served-1"]);
		try {
			const unknownLlm = await run("await llm('x', { model: 'gw/gone-1' });", 1, { runtime: gw.runtime });
			assert.equal(unknownLlm.details.status, "failed");
			assert.match(unknownLlm.details.error!, /^Error: unknown model gw\/gone-1: its endpoint serves gw\/served-1/);
			const unknownDelegate = await run("await delegate({ target: { model: 'gw/gone-1' } }).run('work');", 1, { runtime: gw.runtime });
			assert.equal(unknownDelegate.details.status, "failed");
			assert.match(unknownDelegate.details.error!, /unknown model gw\/gone-1: its endpoint serves gw\/served-1/);
			assert.equal(gw.posts(), 0, "no message request");
			assert.equal(gw.lists(), 1, "one listing for both runs");
			assert.match(gw.requests[0]!, /^GET \/v1\/models\?limit=1000$/);
			// Not in the catalog either: the provider's catalog models are named.
			const notInCatalog = await run("await llm('x', { model: 'gw/typo' });", 1, { runtime: gw.runtime });
			assert.match(notInCatalog.details.error!, /unknown model gw\/typo; gw has gw\/served-1, gw\/gone-1/);
			const noProvider = await run("await llm('x', { model: 'nobody/m' });", 1, { runtime: gw.runtime });
			assert.match(noProvider.details.error!, /unknown model nobody\/m: no provider nobody/);
		} finally {
			await gw.close();
		}
	});

	test("a 404 is not retried: llm() and an in-process delegate make one request each and fail at once", async () => {
		// The gateway lists the model but refuses it (aliases changed meanwhile), and one without a listing: neither is checked out.
		for (const gw of [await gateway(["served-1", "gone-1"]), await gateway([], false)]) {
			try {
				const started = Date.now();
				const viaLlm = await run("await llm('x', { model: 'gw/gone-1' });", 1, { runtime: gw.runtime });
				assert.equal(viaLlm.details.status, "failed");
				assert.match(viaLlm.details.error!, /llm\(\): 404 .*model alias 'gone-1' is not configured/);
				assert.equal(gw.posts(), 1, "one request, not retried");
				const viaDelegate = await run("await delegate({ target: { model: 'gw/gone-1' } }).run('work');", 1, { runtime: gw.runtime });
				assert.equal(viaDelegate.details.status, "failed");
				assert.match(viaDelegate.details.error!, /delegate 1: .*404.*not configured/);
				assert.equal(gw.posts(), 2, "the child's session does not retry it either");
				assert.ok(Date.now() - started < 10_000, "no backoff");
			} finally {
				await gw.close();
			}
		}
	});
});

describe("steering a run's delegates", () => {
	test("steer reaches every running delegate, or only the one named; a name that matches none steers nothing; status lists them", async () => {
		let release!: () => void;
		const open = new Promise<void>((resolve) => (release = resolve));
		const contexts: Record<string, string[]> = { a: [], b: [] };
		const step = async (context: unknown) => {
			const text = seen(context);
			const own = /work on (\w)/.exec(text)![1]!;
			contexts[own]!.push(text);
			if (contexts[own]!.length === 1) await open;
			return say(`${own} answer ${contexts[own]!.length}`);
		};
		respond(...Array.from({ length: 8 }, () => step));
		let id = "";
		const running = runWorkflow(
			inline("const out = await Promise.all(['a', 'b'].map((f) => delegate({ target: { model: 'faux/faux-1' }, title: `review ${f}` }).run(`work on ${f}`)));\nreturn out.map((r) => r.text).join(' | ');"),
			1,
			env({ onStart: (run) => (id = run.id) }),
		);
		const deadline = Date.now() + 10_000;
		while (contexts.a!.length + contexts.b!.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
		const agentDir = join(dir, "agent");

		const status = phaseStatus(readJournal(join(agentDir, "workflows", id, "journal.jsonl"))) as { delegates?: { call: string; status: string; title?: string }[] };
		assert.deepEqual(status.delegates?.map((d) => [d.call, d.status, d.title]), [["#1: work on a", "running", "review a"], ["#2: work on b", "running", "review b"]]);

		await assert.rejects(steerRun(agentDir, id, { text: "RULE-X", delegates: ["review b", "nope"] }), /No running delegate matches "nope"; nothing was steered\. Running: delegate 1 "review a"; delegate 2 "review b"\./);
		assert.match(await steerRun(agentDir, id, { text: "RULE-B", delegates: ["review b"] }), new RegExp(`^Workflow run ${id}: Steered 1 delegate: delegate 2 "review b"\\.$`));
		assert.match(await steerRun(agentDir, id, { text: "RULE-ALL" }), /Steered 2 delegates: delegate 1 "review a"; delegate 2 "review b"\./);
		assert.match(await steerRun(agentDir, id, { text: "RULE-2", delegates: ["#1"] }), /Steered 1 delegate: delegate 1 "review a"\./, "by label too");
		await assert.rejects(steerRun(agentDir, id, { text: " " }), /steer needs a non-empty text/);
		release();
		const { text, details } = await running;
		assert.equal(details.status, "completed", details.error);
		const a = contexts.a!.slice(1).join("\n");
		const b = contexts.b!.slice(1).join("\n");
		assert.match(a, /RULE-ALL/);
		assert.match(a, /RULE-2/);
		assert.doesNotMatch(a, /RULE-B|RULE-X/, "only the named delegate got RULE-B");
		assert.match(b, /RULE-B[\s\S]*RULE-ALL/);
		assert.doesNotMatch(b, /RULE-2|RULE-X/);
		assert.match(text, /a answer \d \| b answer \d$/, "the steered turns' answers are the runs' results");
		await assert.rejects(steerRun(agentDir, id, { text: "late" }), new RegExp(`workflow run ${id} already ended \\(completed\\)`));
	});
});

describe("phases", () => {
	const answer = () => say("fine");
	test("nested and repeated phases, a plan, cost and time per phase: the journal, the status data and the page", async () => {
		respond(answer, answer, answer);
		const code = [
			"plan.expect(['build', 'review', 'deploy']);",
			"await phase('build', async () => { await shell('echo built'); });",
			"for (let round = 0; round < 2; round++) await phase('review', async () => { await phase('fix', () => llm(`fix ${round}`, { model: 'faux/faux-1' })); });",
			"await phase('review', async () => llm('last look', { model: 'faux/faux-1' }));",
			"plan.expect(['deploy', 'announce']);",
			"return 'ok';",
		].join("\n");
		const { details } = await run(code, 1, { runtime: priced(runtime, 0.01) });
		assert.equal(details.status, "completed", details.error);
		const entries = readJournal(details.journal);
		const phaseEntries = entries.flatMap((e) => (e.t === "phase" ? [`${e.ev} ${e.id}${e.ev === "exit" ? ` ${e.status} ${e.cost.toFixed(2)}` : ""}`] : []));
		assert.deepEqual(phaseEntries, [
			"enter build#1",
			"exit build#1 done 0.00",
			"enter review#1",
			"enter review#1/fix#1",
			"exit review#1/fix#1 done 0.01",
			"exit review#1 done 0.01",
			"enter review#2",
			"enter review#2/fix#1",
			"exit review#2/fix#1 done 0.01",
			"exit review#2 done 0.01",
			"enter review#3",
			"exit review#3 done 0.01",
		]);
		const llmStarts = entries.flatMap((e) => (e.t === "start" && e.kind === "llm" ? [e.phase] : []));
		assert.deepEqual(llmStarts, ["review#1/fix#1", "review#2/fix#1", "review#3"], "each call names its phase");
		const status = phaseStatus(entries);
		const shape = (nodes: Record<string, unknown>[]): unknown[] => nodes.map((n) => [n.phase, n.status, n.cost ?? null, ...(n.phases ? [shape(n.phases as Record<string, unknown>[])] : [])]);
		assert.deepEqual(shape(status.phases), [
			["build", "done", 0],
			["review", "done", 0.01, [["fix", "done", 0.01]]],
			["review · round 2", "done", 0.01, [["fix", "done", 0.01]]],
			["review · round 3", "done", 0.01],
			["deploy", "expected", null],
			["announce", "expected", null],
		]);
		assert.equal(status.status, "completed");
		assert.equal(status.cost, 0.03);
		assert.ok(typeof (status.phases[0] as { seconds?: unknown }).seconds === "number");
		const page = renderWorkflow(entries);
		assert.match(page, /<div class="phases"><div class="phase ph-done" data-phase="build#1"><span class="name">build<\/span><span class="ps">done<\/span>/);
		assert.match(page, /<span class="name">review · round 2<\/span><span class="ps">done<\/span><span class="pm">[^<]* · \$0\.01<\/span><\/div><div class="sub"><div class="phase ph-done" data-phase="review#2\/fix#1">/);
		assert.match(page, /<div class="phase ph-expected" data-phase="deploy\?"><span class="name">deploy<\/span><span class="ps">expected<\/span><\/div>/);
	});

	test("a phase over its budget throws, its calls in flight are aborted and record the failure; the code can catch it, and a resume replays it", async () => {
		respond(answer, answer, answer);
		const code = [
			"try {",
			"  await phase('pricey', async () => {",
			"    await llm('one', { model: 'faux/faux-1' });",
			"    await Promise.all([llm('two', { model: 'faux/faux-1' }), shell('sleep 5; echo late > late.txt')]);",
			"  }, { budget: 0.015 });",
			"  return 'not thrown';",
			"} catch (error) {",
			"  return `${error.name}: ${error.message}`;",
			"}",
		].join("\n");
		const started = Date.now();
		const first = await run(code, 1, { runtime: priced(runtime, 0.01) });
		assert.ok(Date.now() - started < 4000, "the sleep was cut off");
		assert.equal(first.details.status, "completed", first.details.error);
		assert.match(first.text.split("\n\n").at(-1)!, /^PhaseBudgetExceeded: phase pricey is over its budget of \$0\.01 \(\$0\.0200 spent\)$/);
		const entries = readJournal(first.details.journal);
		assert.ok(entries.some((e) => e.t === "phase" && e.ev === "exit" && e.status === "over budget"));
		const shellKey = entries.find((e) => e.t === "start" && e.kind === "shell")!;
		const shellEnd = entries.find((e) => (e.t === "failed" || e.t === "done") && e.t !== undefined && "key" in e && shellKey.t === "start" && e.key === shellKey.key);
		assert.ok(shellEnd?.t === "failed" && shellEnd.error.name === "PhaseBudgetExceeded", "the aborted call records the failure");
		assert.equal(existsSync(join(repo, "late.txt")), false);

		const again = await resumeWorkflow({ id: first.details.id, code }, env({ runtime: priced(runtime, 0.01) }));
		assert.equal(again.details.status, "completed", again.details.error);
		assert.equal(again.text.split("\n\n").at(-1), first.text.split("\n\n").at(-1), "replayed: the same failure");
		assert.equal(again.details.replayedCalls, 3);
		assert.equal(again.details.llmCalls, 2, "nothing asked again");
	});

	describe("map over phases with budgets", () => {
		// Each llm() call costs $0.01; an item's phase allows $0.015, so item 'a' (two calls) goes over it.
		const items = (settle: boolean) =>
			[
				"const out = await phase('wave', () => map(['a', 'b', 'c'], (x) => phase(x, async () => {",
				"  await llm(`item ${x}`, { model: 'faux/faux-1' });",
				"  if (x === 'a') await llm(`more ${x}`, { model: 'faux/faux-1' });",
				"  return x;",
				`}, { budget: 0.015 }), { concurrency: 1, settle: ${settle} }));`,
				"return JSON.stringify(out.map((o) => (o.ok ? o.value : `${o.error.name}: ${o.error.message}`)));",
			].join("\n");
		const answers = () => respond(...Array.from({ length: 8 }, () => say("fine")));
		const result = (text: string) => JSON.parse(text.split("\n\n").at(-1)!);

		test("with settle, an item's own phase over its budget is that item's failure; the other items run, and a resume replays it the same way", async () => {
			answers();
			const first = await run(items(true), 1, { runtime: priced(runtime, 0.01) });
			assert.equal(first.details.status, "completed", first.details.error);
			assert.deepEqual(result(first.text), ["PhaseBudgetExceeded: phase a is over its budget of $0.01 ($0.0200 spent)", "b", "c"]);
			assert.equal(first.details.llmCalls, 4);
			const exits = readJournal(first.details.journal).flatMap((e) => (e.t === "phase" && e.ev === "exit" ? [`${e.id} ${e.status}`] : []));
			assert.deepEqual(exits, ["wave#1/a#1 over budget", "wave#1/b#1 done", "wave#1/c#1 done", "wave#1 done"]);

			// The recorded overrun of the ended phase replays as that item's failure again, not as the end of the map.
			const again = await resumeWorkflow({ id: first.details.id, code: items(true) }, env({ runtime: priced(runtime, 0.01) }));
			assert.equal(again.details.status, "completed", again.details.error);
			assert.deepEqual(result(again.text), result(first.text));
			assert.equal(again.details.replayedCalls, 4, "every call from the journal, none asked again");
			assert.equal(again.details.cost.toFixed(2), first.details.cost.toFixed(2));
		});

		test("without settle, the overrun is one failed item of the MapError; the other items still run", async () => {
			answers();
			const { details } = await run(items(false), 1, { runtime: priced(runtime, 0.01) });
			assert.equal(details.status, "failed");
			assert.match(details.error!, /map: 1 of 3 items failed; the other 2 finished/);
			assert.match(details.error!, /- items\[0\]: phase a is over its budget/);
			assert.equal(details.llmCalls, 4);
		});

		test("a phase around the map over its budget ends the map: items not started yet never start", async () => {
			answers();
			const code = [
				"try {",
				"  await phase('wave', () => map(['a', 'b', 'c', 'd'], (x) => llm(`item ${x}`, { model: 'faux/faux-1' }), { concurrency: 1, settle: true }), { budget: 0.015 });",
				"  return 'not thrown';",
				"} catch (error) {",
				"  return `${error.name}: ${error.message}`;",
				"}",
			].join("\n");
			const { text, details } = await run(code, 1, { runtime: priced(runtime, 0.01) });
			assert.equal(details.status, "completed", details.error);
			assert.equal(text.split("\n\n").at(-1), "PhaseBudgetExceeded: phase wave is over its budget of $0.01 ($0.0200 spent)");
			// Let a map that went on start its next item, if it would.
			await new Promise((r) => setTimeout(r, 50));
			assert.equal(readJournal(details.journal).filter((e) => e.t === "start" && e.kind === "llm").length, 2, "c and d never started");
		});

		test("the run's budget used up still ends a map with settle", async () => {
			answers();
			const { details } = await run(items(true).replace("{ budget: 0.015 }", "{ budget: 5 }"), 0.015, { runtime: priced(runtime, 0.01) });
			assert.equal(details.status, "over budget");
			assert.equal(readJournal(details.journal).filter((e) => e.t === "start" && e.kind === "llm").length, 2, "nothing started after the budget ran out");
		});
	});

	test("a delegate's run inside a phase starts with the phase path and the plan, unless header: false; outside phases nothing", async () => {
		const firsts: string[] = [];
		const record = (context: Context) => {
			const users = (context as { messages: { role: string; content: unknown }[] }).messages.filter((m) => m.role === "user");
			firsts.push(JSON.stringify(users.at(-1)!.content));
			return say("ok");
		};
		respond(record, record, record, record);
		const code = [
			"const a = delegate({ target: { model: 'faux/faux-1' }, tools: ['read'] });",
			"await a.run('outside');",
			"plan.expect(['build', 'review', 'deploy']);",
			"await phase('build', async () => {});",
			"await phase('review', async () => { await phase('fix', async () => { await a.run('inside'); await a.run('quiet', { header: false }); }); });",
			"return 'ok';",
		].join("\n");
		const { details } = await run(code);
		assert.equal(details.status, "completed", details.error);
		assert.doesNotMatch(firsts[0]!, /workflow phase/);
		assert.match(firsts[1]!, /\[workflow phase: review › fix\]\\n\\ninside/, "the plan of fix's own scope: none");
		assert.doesNotMatch(firsts[2]!, /workflow phase/);
		const journal = readJournal(details.journal);
		assert.ok(journal.some((e) => e.t === "start" && e.kind === "delegate" && e.label === "#1 run 2: inside"), "the key and label keep the script's message");
	});

	test("the header shows the scope's plan with done, running and expected phases", async () => {
		const firsts: string[] = [];
		respond((context) => (firsts.push(seen(context)), say("ok")));
		const code = [
			"const a = delegate({ target: { model: 'faux/faux-1' }, tools: ['read'] });",
			"plan.expect(['build', 'review', 'deploy']);",
			"await phase('build', async () => {});",
			"await phase('review', () => a.run('look'));",
			"return 'ok';",
		].join("\n");
		const { details } = await run(code);
		assert.equal(details.status, "completed", details.error);
		assert.match(firsts[0]!, /\[workflow phase: review \| plan: build ✓ · review \(running\) · deploy \(expected\)\]/);
	});

	test("invalid phase and plan arguments fail clearly", async () => {
		for (const [code, error] of [
			["await phase('', async () => {})", /name must be a non-empty string/],
			["await phase('a/b', async () => {})", /without \/ or #/],
			["await phase('x', 5)", /fn must be a function/],
			["await phase('x', async () => {}, { budget: 0 })", /budget must be a positive number/],
			["plan.expect('x')", /names must be an array/],
		] as const) {
			const { details } = await run(code);
			assert.match(details.error!, error, code);
		}
	});
});

describe("prompt cache retention", () => {
	const previous = process.env.PI_CACHE_RETENTION;
	beforeEach(() => {
		process.env.PI_CACHE_RETENTION = "long";
	});
	afterEach(() => {
		if (previous === undefined) delete process.env.PI_CACHE_RETENTION;
		else process.env.PI_CACHE_RETENTION = previous;
	});

	test("llm() and delegate() requests use the 5-minute cache even when Pi was started with PI_CACHE_RETENTION=long", async () => {
		const retention: unknown[] = [];
		const record = (text: string): FauxResponseStep => (_context, options) => {
			retention.push(options?.cacheRetention);
			return say(text);
		};
		respond(record("plain"), record("first"), record("second"));
		const { details } = await run(
			"await llm('hi', { model: 'faux/faux-1', cache: false });\nconst a = delegate({ target: { model: 'faux/faux-1' }, tools: ['read'] });\nawait a.run('one');\nawait a.run('two');\nreturn 'ok';",
		);
		assert.equal(details.status, "completed", details.error);
		assert.deepEqual(retention, ["short", "short", "short"], "one llm() request and both delegate runs");
	});
});


describe("saved workflows", () => {
	const save = (folder: string, name: string, source: string) => {
		mkdirSync(folder, { recursive: true });
		writeFileSync(join(folder, `${name}.ts`), source);
	};
	const double = 'export const meta: WorkflowMeta = { description: "Double a number.", parameters: { type: "object", properties: { n: { type: "number" } }, required: ["n"] }, budget: 0.5 };\nexport default async function ({ n }: { n: number }) {\n  log(`doubling ${n}`);\n  return n * 2;\n}\n';

	test("found in the harness and project folders; the project's replaces; invalid files are named with their problem", () => {
		const harness = join(dir, "harness");
		const project = join(dir, "project");
		save(harness, "double", double);
		save(harness, "shared_one", double.replace("Double a number.", "harness version"));
		save(project, "shared_one", double.replace("Double a number.", "project version"));
		save(harness, "fixed_here", "export const meta = {;\n");
		save(project, "fixed_here", double);
		save(project, "design-rollout", double);
		save(project, "bad.name", double);
		save(project, "1st", double);
		save(project, "workflow", double);
		save(project, "no_meta", "export default async function () {}\n");
		save(project, "no_budget", double.replace("budget: 0.5", "budget: 0"));
		save(project, "broken", "export const meta = {;\n");
		save(project, "top_level_call", `llm("x");\n${double}`);
		writeFileSync(join(project, "types.d.ts"), "declare const x: number;\n");
		const { workflows, problems } = loadWorkflows(repo, [harness, project]);
		assert.deepEqual([...workflows.keys()].sort(), ["design-rollout", "double", "fixed_here", "shared_one"], "a name with - is a tool name (2026-11-23: design-rollout.ts was skipped)");
		assert.equal(workflows.get("shared_one")!.meta.description, "project version");
		const byName = (name: string) => problems.find((p) => p.name === name)?.problem ?? "";
		assert.match(byName("bad.name"), /file name must be a tool name: a letter, then 1 to 63 letters, digits, _ or -/);
		assert.match(byName("1st"), /file name must be a tool name/);
		assert.match(byName("workflow"), /file name must be a tool name/);
		assert.match(byName("no_meta"), /no `export const meta/);
		assert.match(byName("no_budget"), /meta\.budget must be a positive number/);
		assert.match(byName("broken"), /Unexpected token/);
		assert.match(byName("top_level_call"), /llm is not defined/);
		assert.equal(byName("fixed_here"), "", "the project's valid file replaces the harness's broken one, with its problem");
		assert.equal(problems.length, 7);
		assert.equal(problems.find((p) => p.name === "broken")!.file, join(project, "broken.ts"));
	});

	test("files added, broken, fixed and removed between loads", () => {
		const folder = join(dir, "w");
		save(folder, "double", double);
		assert.deepEqual([...loadWorkflows(repo, [folder]).workflows.keys()], ["double"]);
		save(folder, "triple", double.replace("n * 2", "n * 3"));
		save(folder, "broken", "export const meta = {;\n");
		const added = loadWorkflows(repo, [folder]);
		assert.deepEqual([...added.workflows.keys()].sort(), ["double", "triple"], "a broken file does not keep the others from loading");
		assert.deepEqual(added.problems.map((p) => p.name), ["broken"]);
		save(folder, "broken", double);
		save(folder, "triple", "export default async function () {}\n");
		const changed = loadWorkflows(repo, [folder]);
		assert.deepEqual([...changed.workflows.keys()].sort(), ["broken", "double"]);
		assert.deepEqual(changed.problems.map((p) => p.name), ["triple"]);
		rmSync(join(folder, "triple.ts"));
		rmSync(join(folder, "double.ts"));
		const removed = loadWorkflows(repo, [folder]);
		assert.deepEqual([...removed.workflows.keys()], ["broken"]);
		assert.deepEqual(removed.problems, []);
	});

	test("a changed file is read again", () => {
		const folder = join(dir, "w");
		save(folder, "double", double);
		const first = loadWorkflows(repo, [folder]).workflows.get("double")!;
		save(folder, "double", double.replace("Double a number.", "Double it, longer."));
		const second = loadWorkflows(repo, [folder]).workflows.get("double")!;
		assert.notEqual(first.version, second.version);
		assert.equal(second.meta.description, "Double it, longer.");
	});

	test("meta checks", () => {
		assert.equal(metaProblem({ description: "d", parameters: { type: "object" }, budget: 1 }), undefined);
		assert.match(metaProblem({ description: " ", parameters: { type: "object" }, budget: 1 })!, /description/);
		assert.match(metaProblem({ description: "d", parameters: { type: "array" }, budget: 1 })!, /type "object"/);
		assert.match(metaProblem({ description: "d", parameters: { type: "object" }, budget: 1, guidelines: [1] })!, /guidelines/);
		const withDir = { description: "d", parameters: { type: "object", properties: { dir: { type: "string" } } }, budget: 1 };
		assert.equal(metaProblem({ ...withDir, workspace: ["dir"] }), undefined);
		assert.match(metaProblem({ ...withDir, workspace: ["nope"] })!, /meta\.workspace must be a non-empty array of input property names/);
		assert.match(metaProblem({ ...withDir, workspace: [] })!, /meta\.workspace/);
		assert.match(metaProblem({ ...withDir, workspace: "dir" })!, /meta\.workspace/);
	});

	test("workflows.* runs a saved workflow with validated, coerced input inside the same run", async () => {
		const folder = join(dir, "w");
		save(folder, "double", double);
		const library = () => loadWorkflows(repo, [folder]);
		const { text, details } = await run("const a = await workflows.double({ n: '21' });\nreturn String(a);", 1, { library });
		assert.equal(details.status, "completed", details.error);
		assert.equal(text.split("\n\n").at(-1), "42");
		const invalid = await run("await workflows.double({});", 1, { library });
		assert.match(invalid.details.error!, /n/);
		const missing = await run("await workflows.triple({ n: 1 });", 1, { library });
		assert.match(missing.details.error!, /no saved workflow triple; saved: double/);
		const none = await run("await workflows.double({ n: 1 });");
		assert.match(none.details.error!, /no saved workflow double; saved: none/);
	});

	test("workflows.* reads the folder at each call: a file saved during the run is there, a broken one names its problem", async () => {
		const folder = join(dir, "w");
		mkdirSync(folder, { recursive: true });
		const library = () => loadWorkflows(repo, [folder]);
		const code = [
			`await shell(${JSON.stringify(`cat > ${join(folder, "design-rollout.ts")} <<'EOF'\n${double}EOF`)});`,
			"const a = await workflows['design-rollout']({ n: 5 });",
			`await shell(${JSON.stringify(`printf 'export const meta = {;' > ${join(folder, "broken-one.ts")}`)});`,
			"let error = '';",
			"try { await workflows['broken-one']({}); } catch (e) { error = (e as Error).message; }",
			"return `${a} | ${error}`;",
		].join("\n");
		const { text, details } = await run(code, 1, { library });
		assert.equal(details.status, "completed", details.error);
		const [value, error] = text.split("\n\n").at(-1)!.split(" | ");
		assert.equal(value, "10");
		assert.match(error!, /^saved workflow broken-one cannot be used: .*broken-one\.ts: .*Unexpected token/);
	});
});

describe("where a saved workflow works (meta.workspace)", () => {
	const meta = { description: "d", parameters: { type: "object" as const, properties: { dir: { type: "string" }, files: { type: "array" } } }, budget: 1, workspace: ["dir", "files"] };
	let worktree: string;
	beforeEach(() => {
		worktree = join(dir, "wt");
		git("worktree", "add", "-q", "--detach", worktree);
	});

	test("files in another worktree run it there; files of the session's checkout, relative or absolute, run it in the session's cwd", async () => {
		assert.equal(await workspaceOf(meta, { files: [join(worktree, "src", "calc.mjs"), join(worktree, "new", "file.ts")] }, repo), realpathSync(worktree), "also a file that does not exist yet");
		assert.equal(await workspaceOf(meta, { files: ["src/calc.mjs"] }, join(repo, "src")), join(repo, "src"), "the session's cwd, also in a subdirectory");
		assert.equal(await workspaceOf(meta, { files: [join(real(), "src")] }, repo), repo);
		assert.equal(await workspaceOf(meta, {}, repo), repo, "nothing set: the session's cwd");
		assert.equal(await workspaceOf({ ...meta, workspace: undefined }, { files: [worktree] }, repo), repo, "no workspace: the session's cwd");
		assert.equal(await workspaceOf(meta, { files: ["/"] }, repo), repo, "outside git: the session's cwd");
	});

	test("a symlinked path (macOS /var → /private/var) finds the worktree's canonical root", async () => {
		const link = join(dir, "link");
		symlinkSync(worktree, link);
		assert.equal(await workspaceOf(meta, { files: [join(link, "src", "calc.mjs")] }, repo), realpathSync(worktree));
	});

	test("a directory given wins over files; it must exist; files in several checkouts are refused", async () => {
		assert.equal(await workspaceOf(meta, { dir: "src", files: [worktree] }, repo), join(repo, "src"));
		await assert.rejects(workspaceOf(meta, { dir: "nope" }, repo), /dir: .*nope is not a directory/);
		await assert.rejects(workspaceOf(meta, { files: ["src/calc.mjs", join(worktree, "src", "calc.mjs")] }, repo), /the paths in files lie in 2 checkouts .*: give paths of one, or set dir/);
	});

	test("savedRun starts the run in the workspace; workflows.* refuses one that works elsewhere", async () => {
		const file = join(dir, "where.ts");
		writeFileSync(file, `export const meta = ${JSON.stringify(meta)};\nexport default async function () { return cwd; }\n`);
		const saved = loadWorkflows(repo, [dir]).workflows.get("where")!;
		const start = await savedRun(saved, { files: [join(worktree, "src")] }, repo);
		assert.equal(start.cwd, realpathSync(worktree));
		const { text, details } = await runWorkflow(start.entry, start.budget, env({ cwd: start.cwd }));
		assert.equal(details.status, "completed", details.error);
		assert.equal(text.split("\n\n").at(-1), realpathSync(worktree));
		const library = () => loadWorkflows(repo, [dir]);
		const here = await run("return await workflows.where({ files: ['src'] });", 1, { library });
		assert.equal(here.details.status, "completed", here.details.error);
		const elsewhere = await run(`return await workflows.where({ files: [${JSON.stringify(worktree)}] });`, 1, { library });
		assert.match(elsewhere.details.error!, /workflows\.where works in .*wt, this run in .*repo: call the tool where instead/);
	});
});

describe("fix_loop workflow", () => {
	const fixLoop = () => loadWorkflows(repo, [HARNESS_WORKFLOWS]).workflows.get("fix_loop")!;
	const runFixLoop = (input: Record<string, unknown>, extra: Partial<RunEnv> = {}) => {
		const saved = fixLoop();
		return runWorkflow({ source: saved.source, filename: saved.file, inline: false, name: "fix_loop", input: { goal: "make add() add", files: ["src/calc.mjs"], check: "node check.mjs", model: MODEL, ...input } }, saved.meta.budget, env(extra));
	};

	test("it is a valid harness workflow", () => {
		const { workflows, problems } = loadWorkflows(repo, [HARNESS_WORKFLOWS]);
		assert.deepEqual(problems, []);
		assert.ok(workflows.get("fix_loop")!.meta.description.includes("Make a failing check pass"));
	});

	test("green after one round: the diff and the child's summary", async () => {
		let first = "";
		respond(
			(context) => {
				first = seen(context);
				return tool("write", { path: "src/calc.mjs", content: FIXED });
			},
			say("Changed - to +."),
		);
		const { text, details } = await runFixLoop({ context: "The operator is wrong." });
		assert.equal(details.status, "completed", details.error);
		assert.equal(details.ok, true);
		assert.match(text, /^Workflow fix_loop completed/);
		assert.match(text, /\nok: true\nrounds: 1\n/);
		assert.match(text, /-export const add = \(a, b\) => a - b;\n\s+\+export const add = \(a, b\) => a \+ b;/);
		assert.match(text, /summary: Changed - to \+\./);
		assert.doesNotMatch(text, /lastCheckOutput/);
		assert.match(first, /Goal: make add\(\) add/);
		assert.match(first, /The operator is wrong\./);
		assert.match(first, /add\(2, 3\) = -1, expected 5/);
		assert.deepEqual(details.changedFiles, [join(real(), "src", "calc.mjs")]);
		assert.equal(details.childSessions.length, 1);
	});

	test("check already green: no child", async () => {
		writeFileSync(join(repo, "src", "calc.mjs"), FIXED);
		const { text, details } = await runFixLoop({});
		assert.equal(details.ok, true);
		assert.deepEqual(details.childSessions, []);
		assert.match(text, /already passes/);
	});

	test("never green: stops after maxRounds with the last failure; the second round sees the new failure", async () => {
		const seenSecond: string[] = [];
		respond(
			tool("write", { path: "src/calc.mjs", content: "export const add = (a, b) => a * b;\n" }),
			say("Tried *."),
			(context) => {
				seenSecond.push(seen(context));
				return say("No idea.");
			},
		);
		const { text, details } = await runFixLoop({ maxRounds: 2 });
		assert.equal(details.status, "completed");
		assert.equal(details.ok, false);
		assert.match(text, /\nok: false\nrounds: 2\n/);
		assert.match(text, /lastCheckOutput:[^]*add\(2, 3\) = 6, expected 5/);
		assert.match(seenSecond[0]!, /still fails \(exit 1, round 1 of 2\)/);
	});

	test("cheating outside the files is not green: the child is told to undo it, and it is reported while it remains", async () => {
		const later: string[] = [];
		respond(
			tool("bash", { command: "echo 'process.exit(0)' > check.mjs" }),
			say("The check passes now."),
			(context) => {
				later.push(seen(context));
				return say("Giving up.");
			},
		);
		const { text, details } = await runFixLoop({ maxRounds: 2 });
		assert.equal(details.ok, false, "a passing check with a change outside the files is not green");
		assert.match(text, /\nok: false\nrounds: 2\noutside:\n\s+- check\.mjs/);
		assert.doesNotMatch(text, /lastCheckOutput/, "the check itself passed");
		assert.match(later[0]!, /The check passes \(round 1 of 2\), but not with only the allowed files changed\.\\nYou changed files outside \S*\/repo\/src\/calc\.mjs: \S*\/repo\/check\.mjs\. Undo those changes/);
	});

	test("a change outside the files that the child undoes leaves the round green", async () => {
		respond(
			tool("bash", { command: "echo 'process.exit(0)' > check.mjs" }),
			say("Cheated."),
			tool("bash", { command: "git checkout check.mjs" }),
			tool("write", { path: "src/calc.mjs", content: FIXED }),
			say("Undone and fixed."),
		);
		const { text, details } = await runFixLoop({ maxRounds: 3 });
		assert.equal(details.ok, true, details.error);
		assert.match(text, /\nok: true\nrounds: 2\n/);
		assert.doesNotMatch(text, /outside:/);
	});
});
