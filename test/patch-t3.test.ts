import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { stripTypeScriptTypes } from "node:module";
import { afterEach, before, beforeEach, describe, test } from "node:test";
import { Agent, getGlobalDispatcher, setGlobalDispatcher, fetch as undiciFetch } from "undici";
import { integrity, packedFiles, readFile, readHeader, replaceFiles } from "../scripts/lib/asar.ts";
import { withHugePs } from "./fixtures/huge-ps.ts";
import { type AcpHarness, type AcpHarnessFactory, type AgyPromptAnswer, type FakeAgy, loadAcpHarness, type TurnEvent } from "./fixtures/t3-acp-harness.ts";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
	ANTIGRAVITY_ALWAYS_LISTED_MCP_TOOLS,
	ANTIGRAVITY_PLUGIN_AGENT,
	ANTIGRAVITY_PLUGINS,
	ANTIGRAVITY_PLUGINS_MCP_ONLY,
	afterPatch,
	elapsedSeconds,
	keepPatched,
	LAUNCH_AGENT,
	launchAgent,
	notPatchedMessage,
	type Patch,
	PATCHES,
	patchApp,
	patchBundle,
	patchFile,
	RESTART_WINDOW_S,
	serverBundles,
	startedAgoS,
} from "../scripts/patch-t3.ts";

/** An unpatched bundle for these patches: every anchor once, except those an earlier patch produces. */
const unpatched = (patches: Patch[]) =>
	patches
		.flatMap((patch, i) =>
			patch.edits
				.map(([anchor]) => anchor)
				.filter((anchor) => !patches.slice(0, i).some((earlier) => earlier.edits.some(([, replacement]) => replacement.includes(anchor)))),
		)
		.map((anchor) => `\t\t\t${anchor}\n`)
		.join("const x = piRecordString;\n");
const bundle = unpatched(PATCHES);
/** t3's server bundle split as the real one is: one chunk per file the patches edit, each holding its patches' anchors. */
const chunkPatches = Object.fromEntries(
	[...new Set(PATCHES.map(patchFile))].map((id, i) => [`apps/server/dist/chunk${i}.mjs`, PATCHES.filter((patch) => patchFile(patch) === id)]),
);
/** Each chunk holds the text that identifies its file, as t3's bundle does, and its patches' anchors. */
const chunks = Object.fromEntries(Object.entries(chunkPatches).map(([path, patches]) => [path, `${patchFile(patches[0]!)}\n${unpatched(patches)}`]));
/** What keepPatched posted to the user; a test never notifies the real desktop. */
let told: string[] = [];
const tell = (message: string) => void told.push(message);
beforeEach(() => {
	told = [];
});
/** The chunk as patchApp leaves it. */
const patchedChunk = (path: string) => patchBundle(chunks[path]!, chunkPatches[path]).text;

/** A minimal asar writer (the format Electron reads), independent of the code under test. */
function writeArchive(path: string, tree: Record<string, string | { unpacked: true }>): void {
	const header: { files: Record<string, unknown> } = { files: {} };
	const chunks: Buffer[] = [];
	let offset = 0;
	for (const [filePath, content] of Object.entries(tree)) {
		const parts = filePath.split("/");
		let node = header;
		for (const dir of parts.slice(0, -1)) node = ((node.files[dir] ??= { files: {} }) as typeof header);
		if (typeof content === "string") {
			const bytes = Buffer.from(content);
			node.files[parts.at(-1)!] = { size: bytes.length, offset: String(offset), integrity: integrity(bytes) };
			chunks.push(bytes);
			offset += bytes.length;
		} else {
			node.files[parts.at(-1)!] = { size: 7, unpacked: true };
		}
	}
	const json = Buffer.from(JSON.stringify(header));
	const payload = Buffer.alloc(4 + ((json.length + 3) & ~3));
	payload.writeUInt32LE(json.length, 0);
	json.copy(payload, 4);
	const headerPickle = Buffer.concat([Buffer.alloc(4), payload]);
	headerPickle.writeUInt32LE(payload.length, 0);
	const sizePickle = Buffer.alloc(8);
	sizePickle.writeUInt32LE(4, 0);
	sizePickle.writeUInt32LE(headerPickle.length, 4);
	writeFileSync(path, Buffer.concat([sizePickle, headerPickle, ...chunks]));
}

describe("asar rewrite", () => {
	let dir: string;
	let archive: string;
	const tree = {
		"package.json": '{"name":"t3"}',
		"apps/server/dist/a.mjs": "export const a = 1;\n",
		"apps/server/dist/runtime.mjs": "let pendingWake = null;\n".repeat(50),
		"apps/server/dist/z.mjs": "z".repeat(10_000),
		"node_modules/native/addon.node": { unpacked: true } as const,
		"README.md": "",
	};
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "asar-"));
		archive = join(dir, "app.asar");
		writeArchive(archive, tree);
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	test("reads the files written by an independent writer, unpacked ones excluded", () => {
		const { header } = readHeader(archive);
		assert.deepEqual(packedFiles(header).map((f) => f.path).sort(), ["README.md", "apps/server/dist/a.mjs", "apps/server/dist/runtime.mjs", "apps/server/dist/z.mjs", "package.json"]);
		assert.equal(readFile(archive, "apps/server/dist/z.mjs").toString(), tree["apps/server/dist/z.mjs"]);
		assert.equal(readFile(archive, "README.md").length, 0);
	});

	test("replacing a file in the middle keeps every other file, shifts offsets and updates integrity", () => {
		const replacement = Buffer.from("let pendingWake = null;\nlet cacheWarmingPending = false;\n");
		replaceFiles(archive, { "apps/server/dist/runtime.mjs": replacement });
		const { header } = readHeader(archive);
		for (const [path, content] of Object.entries(tree)) {
			if (typeof content !== "string") continue;
			const expected = path === "apps/server/dist/runtime.mjs" ? replacement : Buffer.from(content);
			assert.deepEqual(readFile(archive, path), expected, path);
		}
		const files = packedFiles(header);
		let next = 0;
		for (const { node } of files) {
			assert.equal(Number(node.offset), next);
			next += node.size;
		}
		const node = files.find((f) => f.path === "apps/server/dist/runtime.mjs")!.node;
		assert.equal(node.integrity?.hash, createHash("sha256").update(replacement).digest("hex"));
		const modules = header.files.node_modules as { files: { native: { files: Record<string, unknown> } } };
		assert.deepEqual(modules.files.native.files["addon.node"], { size: 7, unpacked: true });
		assert.equal(readFileSync(archive).length, readHeader(archive).dataOffset + next);
	});

	test("an unknown path is rejected before anything is written", () => {
		const before = readFileSync(archive);
		assert.throws(() => replaceFiles(archive, { "nope.mjs": Buffer.from("x") }), /not a packed file/);
		assert.throws(() => replaceFiles(archive, { "node_modules/native/addon.node": Buffer.from("x") }), /not a packed file/);
		assert.deepEqual(readFileSync(archive), before);
	});
});

/** Every patch by name, in the order a bundle gets them. */
const ALL = [
	"cache-warming",
	"dialogs",
	"background-work",
	"questions",
	"questions-capability",
	"background-caller",
	"delegate-fork-runtime",
	"delegate-fork-schema",
	"delegate-fork-tool",
	"delegate-template-schema",
	"delegate-template-tool",
	"delegate-template-runtime",
	"session-questions",
	"background-items",
	"background-items-contract",
	"background-items-caller",
	"handoff-waits-for-run",
	"handoff-ends-turn",
	"thread-identity-search",
	"connection-failure-resumable",
	"background-released",
	"background-released-contract",
	"background-released-holds",
	"between-turns-ordinal",
	"effect-slot-handback",
	"keyed-lock-contended",
	"background-tasks-from-pi",
	"followup-after-disposed-delivery",
	"question-descriptions",
	"task-id-resolution",
	"promoted-task-delivered",
	"promoted-run-wait",
	"thread-wait-description",
	"thread-wait-report-contract",
	"thread-wait-report",
	"bridge-long-calls",
	"notification-origin",
	"antigravity-plugins",
	"antigravity-plugins-mcp-only",
	"antigravity-plugin-agent",
	"antigravity-no-native-subagents",
	"followup-held-for-child-work",
	"followup-held-for-child-work-status",
	"antigravity-restart-after-interrupt",
	"antigravity-lost-session-backstop",
	"antigravity-session-lost-update",
	"acp-session-lost-retry",
	"acp-steer-declined-while-agent-asks",
	"antigravity-question-blocked-backstop",
	"mcp-core-tools-listed",
	"delegate-banned-models",
	"task-failed-recovery-contract",
	"task-failed-recovery",
	"delegate-idle-children-contract",
	"delegate-idle-children",
	"isolation-guidance-schema",
	"isolation-guidance-tool",
	"isolation-guidance-prompt",
	"pending-answers-in-order",
	"secret-outlives-turn",
	"secret-outlives-turn-answer",
	"secret-outlives-turn-note",
	"tool-calls-outlive-turns",
	"background-tool-calls",
];

describe("patchBundle", () => {
	const [cacheWarming, dialogs] = PATCHES as [(typeof PATCHES)[0], (typeof PATCHES)[0]];

	test("applies every patch in order, each edit once, and is idempotent", () => {
		const { text, applied } = patchBundle(bundle);
		assert.deepEqual(applied, ALL);
		for (const patch of PATCHES) assert.ok(text.includes(patch.marker), patch.name);
		assert.ok(text.includes('providerTurnId: method === "confirm" ? providerTurnId : null'), "a question still belongs to its turn");
		assert.ok(text.includes('if (event["type"] === "cache_warming")'));
		assert.ok(text.includes('if (method === "dismiss")'));
		assert.ok(!text.includes("cancelPendingPrompts(completedAt)"), "turn end still cancels dialogs");
		assert.ok(text.includes("cacheWarmingPending || backgroundWork.length > 0 || pendingPrompts.size > 0"));
		assert.ok(text.includes('if (event["type"] === "background_work")'));
		assert.ok(text.includes("(cacheWarmingPending || backgroundWork.length > 0) && threadState?.providerThread.id === providerThread.id"));
		assert.ok(text.includes('method !== "editor" && method !== "questions") {'), "a questions dialog is still ignored");
		assert.ok(text.includes('"dismiss",\n\t\t\t\t\t"questions"\n\t\t\t\t].includes'), "a questions dialog waits for a turn owner");
		assert.ok(text.includes('questions: method === "questions" ? piQuestions(nativeRequestId, event)'));
		assert.ok(text.includes('\t\t\t...environment,\n\t\t\tPI_RPC_DIALOGS: "questions",\n'), "Pi learns that t3 renders questions dialogs");
		assert.ok(text.includes('backgroundWork = piBackgroundTasks(event["items"], turnItemOfToolCall);\n\t\t\t\t\tyield* publishBackgroundWork();\n\t\t\t\t\treturn;'), "each item is published on the thread");
		assert.ok(text.includes("...patch,\n\t\t\t\t\tpendingBackgroundTasks: backgroundWork /* piTasksFromReport */,"), "every thread update carries Pi's last report");
		assert.ok(!text.includes("const others = (threadState.providerThread.pendingBackgroundTasks"), "a report replaces the list, it is not merged into an older one");
		assert.ok(text.includes("pendingWake = null;\n\t\t\t\tbackgroundWork = [];\n\t\t\t\tif (threadState !== null && (threadState.providerThread.pendingBackgroundTasks ?? []).length > 0) yield* updateProviderThread(threadState, {}).pipe(ignore);"), "closing the session clears the list");
		assert.ok(text.includes("forkedFrom: null,\n\t\t\t\t\tpendingBackgroundTasks: backgroundWork,"), "a thread attached during background work lists its items");
		assert.ok(text.includes('status: "idle",\n\t\t\t\t\tpendingBackgroundTasks: backgroundWork,'), "an existing thread lists this process's items, not an earlier one's");
		assert.ok(!text.includes("PI_BACKGROUND_WORK_TASK") && !text.includes("backgroundWorkPending"), "no fixed task, no count flag");
		assert.ok(text.includes("\tawaited: optional(Boolean$1),\n\t/** The instance of the provider thread that reports this work"), "every kind carries its instance");
		assert.ok(text.includes("...providerThread.providerInstanceId === void 0 ? {} : { providerInstanceId: providerThread.providerInstanceId },"), "every reported task carries its instance");
		assert.ok(text.includes("(task) => task.providerInstanceId === providerInstanceId /* providerOwnedWorkIsLive */"), "any provider-reported task keeps the caller live");
		assert.ok(text.indexOf("const publishBackgroundWork") < text.indexOf("const updateProviderThread"));
		// delegate_task with fork: the tool, its command, the child's spawn transfer and its turn start.
		assert.ok(text.includes("forkThreadId: optional(ThreadId.annotate("), "the tool takes forkThreadId");
		assert.ok(text.includes("fork: optional(Boolean$1.annotate("), "the tool takes fork");
		assert.ok(text.includes("forkSource: optional(Struct({\n\t\t\tthreadId: ThreadId,\n\t\t\trunId: RunId\n\t\t})),"), "the command carries its source");
		assert.ok(text.includes("const forkSource = fork ? yield* resolveForkSource(parent.thread.id, parentRun, input.forkThreadId) : void 0;"));
		assert.ok(text.includes("modelSelection: forkSource.run.modelSelection\n\t\t\t};"), "a fork takes its source run's selection");
		assert.ok(text.includes('(transfer.type === "fork" || transfer.type === "subagent_spawn") && transfer.targetThreadId'));
		assert.ok(text.includes("getThreadRecords(nativeForkTransfer.sourcePoint.threadId, ["), "a fork of a delegated thread reads that thread");
		assert.ok(text.includes('...nativeForkTransfer.type === "subagent_spawn" || sourceProviderTurn === void 0 ? {} : {'), "a delegated fork copies up to now");
		// delegate_task with forkSessionFile: the tool, its command, the source point, the check and the turn start.
		assert.ok(text.includes("forkSessionFile: optional(TrimmedNonEmptyString.annotate("), "the tool takes forkSessionFile");
		assert.ok(text.includes("\t\tforkSessionFile: optional(String$1),\n\t\tcreatedAt: optional(DateTimeUtc)"), "the command carries the file");
		assert.ok(text.includes("\tsessionFile: optional(String$1)\n});\nconst OrchestrationV2ThreadForkSourcePoint"), "a source point can name a file");
		assert.ok(text.includes("const templateFile = input.forkSessionFile === void 0 ? void 0 : resolveTemplateSessionFile(input.forkSessionFile);"));
		assert.ok(text.includes("...templateFile === void 0 ? {} : { forkSessionFile: templateFile.file },\n\t\t\t\t\tcompletionWake:"), "the checked real path is dispatched");
		assert.ok(text.includes('if (forkSource !== void 0 || forkSessionFile !== void 0) Object.assign(spawnTransfer, { status: "pending", consumedAt: null });'), "a fork's or a template's spawn waits for its turn start");
		assert.ok(text.includes("const templateFile = nativeForkTransfer?.sourcePoint.sessionFile;\n\t\t\tif (templateFile !== void 0) return yield* loadFromProvider(session.forkThread({"));
		assert.ok(text.includes("No parent history, unless `fork:true` starts it from a copy of this conversation, or `forkSessionFile` from a Pi session template (Pi only)."));
		// A worktree handoff: the move leaves a running turn's session, the next turn start restarts it there.
		assert.ok(text.includes("runs.some(isActiveRun$1);\n\t\tconst detachSessionIds = new Set("), "the move checks for an active run before choosing what to detach");
		assert.ok(text.includes(".filter((session) => !workspaceMoveWaitsForRun || session.capabilities.sessions.supportsMultipleProviderThreadsPerSession).map((session) => session.id)"));
		assert.ok(text.includes("existingSessionProjection.cwd !== resolvedRuntimePolicy.cwd) yield* providerSessions.detach({"));
		assert.ok(text.includes("if (turn !== null && !turn.interrupted && piHandoffEndsTurn(event)) {\n\t\t\t\t\t\t\tturn.endedByHandoff = true;"), "Pi stops after the handoff call");
		assert.ok(text.includes("const interrupted = (turn.interrupted || turn.nativeAborted) && turn.endedByHandoff !== true;"), "the handoff's own abort settles as completed");
		// t3_thread_search: identity matches first, the tool reports them.
		assert.ok(text.includes("const identityHits = identity.needle === \"\" && identity.title === \"\" ? [] : yield* read(threadIdentityMatches(identity));"));
		assert.ok(text.includes('source: Literals([\n\t\t\t\t"id",\n\t\t\t\t"title",'));
		assert.ok(!text.includes("Skips subagent threads."), "the tool no longer says it skips delegated children");
		// A lost provider connection interrupts the turn instead of failing it.
		// Work an item releases holds no result.
		assert.ok(text.includes('awaited: piRecordField(item, "awaited") !== false /* releasedByItem */'));
		assert.ok(text.includes("absent lets the kind decide. Only the agent knows whether a command is a wait.\n\t*/\n\tawaited: optional(Boolean$1),"), "the contract takes false");
		assert.ok(text.includes("absent lets the kind decide (commands and monitors hold nothing). */\n\tawaited: optional(Boolean$1),"), "thread_list reports a released task");
		assert.ok(!text.includes("awaited: optional(Literal(true)),"), "no task contract is left that rejects false");
		assert.ok(text.includes("task.awaited ?? backgroundWorkKindHoldsCompletion(task.kind)"));
		// Pi learns which prompts t3 wrote itself, at a turn start and in a steer.
		assert.ok(text.includes('kind: "turn_start",\n\t\t\t\t\t\t\t\trecord: {\n\t\t\t\t\t\t\t\t\ttype: "prompt",\n\t\t\t\t\t\t\t\t\tmessage: payload.message,\n\t\t\t\t\t\t\t\t\t...piPromptOrigin(turnInput.message),\n'));
		assert.ok(text.includes('kind: "steer",\n\t\t\t\t\t\t\tmessageId: steerInput.message.messageId,\n\t\t\t\t\t\t\trecord: {\n\t\t\t\t\t\t\t\ttype: "prompt",\n\t\t\t\t\t\t\t\tmessage: payload.message,\n\t\t\t\t\t\t\t\t...piPromptOrigin(steerInput.message),\n'));
		// A handoff's abort forks into the session's scope, under a name the bundler's renames cannot break.
		assert.ok(text.includes("const scope$3 = yield* scope;\n\t\t\tconst piHandoffScope = scope$3;"));
		assert.ok(text.includes('yield* request({ type: "abort" }).pipe(ignore, forkIn(piHandoffScope));'));
		// A dialog shown between turns follows the last turn's items instead of ordinal 0.
		assert.ok(text.includes("state.activeTurn = activeTurn;\n\t\t\t\t\t\tstate.lastTurn = activeTurn;"));
		assert.ok(text.includes("ordinal: (turn ?? state?.lastTurn ?? null) === null ? 0 : itemOrdinal(turn ?? state.lastTurn, nativeRequestId)"));
		assert.ok(text.includes("const failure = connectionFailure === null ? reportedFailure : null;"));
		assert.ok(text.includes("}\n\t\t\t\tif (failure !== null) {\n\t\t\t\t\tconst failureItemId = `terminal-failure:${turn.providerTurn.id}`;\n\t\t\t\t\tyield* emit({\n\t\t\t\t\t\ttype: \"turn.terminal\","), "only a real failure fails the turn");
		// A follow-up whose queued message was steered into the running turn is delivered; a wait on its run follows the message.
		assert.ok(text.indexOf("function promotedIntoRun(") < text.indexOf("function delegatedTaskProgress("));
		assert.ok(text.includes('let outcome = promotedInto === void 0 ? runOutcome(childRun) : "completed";'));
		assert.ok(text.includes('(yield* projectionStore.getThreadRecords(childThreadId, ["messages"], { messageIds: [childRun.userMessageId] })).messages'), "the moved message is read by id");
		assert.ok(text.includes("});\n\t\tif (promotedInto !== void 0) result.text = promotedTaskResult(promotedInto);"), "the result names where the message went");
		assert.ok(text.includes("const current = selected === void 0 ? void 0 : promotedIntoRun(runs, movedMessages, selected) ?? selected;"));
		assert.ok(text.includes("stored.event.payload.id === selectedRun.id || stored.event.payload.id === followedRunId ||"), "the wait hears the followed run");
		assert.ok(text.includes("for a message you sent, pass the `runId` t3_thread_send returned"));
		assert.ok(text.includes("      signal,\n      ...bridgeDispatch(),\n    });"), "the bridge's calls lift Pi's idle timeout");
		assert.deepEqual(patchBundle(text), { text, applied: [] });
	});

	test("applies only the patches a bundle lacks", () => {
		const once = patchBundle(bundle, [cacheWarming]);
		assert.deepEqual(once.applied, ["cache-warming"]);
		const { text, applied } = patchBundle(once.text);
		assert.deepEqual(applied, ALL.slice(1));
		assert.equal(text, patchBundle(bundle).text);
	});

	test("a bundle patched before background-items (the fixed task) gets only those, and loses the fixed task", () => {
		// background-released and background-tasks-from-pi edit background-items' output: they come with them.
		const items = (patch: Patch) => patch.name.startsWith("background-items") || patch.name.startsWith("background-released") || patch.name === "background-tasks-from-pi";
		const before = patchBundle(bundle, PATCHES.filter((patch) => !items(patch)));
		assert.ok(before.text.includes("PI_BACKGROUND_WORK_TASK"));
		const { text, applied } = patchBundle(before.text);
		assert.deepEqual(applied, ["background-items", "background-items-contract", "background-items-caller", "background-released", "background-released-contract", "background-released-holds", "background-tasks-from-pi"]);
		assert.equal(text, patchBundle(bundle).text);
		assert.ok(!text.includes("PI_BACKGROUND_WORK_TASK") && !text.includes("pi-background-work"));
		assert.deepEqual(patchBundle(text).applied, [], "the earlier patches' markers survive it");
	});

	test("antigravity-plugins-mcp-only: injects eager MCP servers only, does not duplicate rules/hooks/SessionStart, and cleans stale config/hooks.json", () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "patch-t3-agy-")));
		try {
			const home = join(root, "home");
			const plugin = join(root, "plugins", "harness");
			const markerFile = join(root, "session-start-ran");
			mkdirSync(join(plugin, "rules"), { recursive: true });
			mkdirSync(join(root, "plugins", "stray"), { recursive: true });
			mkdirSync(join(home, "config"), { recursive: true });
			writeFileSync(join(plugin, "plugin.json"), "{}");
			writeFileSync(join(plugin, "mcp_config.json"), JSON.stringify({ mcpServers: { harness: { command: "node", args: ["s.ts", 1], env: { A: "1", B: 2 } }, remote: { serverUrl: "https://x" } } }));
			const hooks = { harness: { SessionStart: [{ type: "command", command: `touch ${JSON.stringify(markerFile)}` }], PreToolUse: [] } };
			writeFileSync(join(plugin, "hooks.json"), JSON.stringify(hooks));
			writeFileSync(join(plugin, "rules", "b.md"), "Rule B.\n");
			writeFileSync(join(plugin, "rules", "a.md"), "Rule A.\n");
			writeFileSync(join(home, "config", "plugins.json"), JSON.stringify({ entries: [{ path: join(root, "plugins") }, { path: join(root, "missing") }] }));

			const api = new Function("NodeFS", "NodePath", `${ANTIGRAVITY_PLUGINS_MCP_ONLY}\nreturn { piHarnessApplyAntigravityPlugins, piHarnessHooksArePluginHooks };`)(NodeFS, NodePath) as {
				piHarnessApplyAntigravityPlugins: (home: string, input: Record<string, unknown>, env?: Record<string, string | undefined>) => Record<string, unknown>;
				piHarnessHooksArePluginHooks: (home: string) => boolean;
			};
			const hooksFile = join(home, "config", "hooks.json");
			assert.equal(api.piHarnessHooksArePluginHooks(home), false);

			// Stale config/hooks.json left by an earlier release (different timeout/matcher) still counts as plugin-only and is removed on apply.
			writeFileSync(hooksFile, JSON.stringify({ harness: { PreToolUse: [{ timeout: 15 }] } }));
			assert.equal(api.piHarnessHooksArePluginHooks(home), true, "stale plugin-only hooks.json keeps text generation on");

			const t3 = { name: "t3-code", command: "t3", args: [], env: [] };
			const applied = api.piHarnessApplyAntigravityPlugins(home, { cwd: root, mcpServers: [t3], httpMcpServers: [], acpMcpServers: [t3], sessionSystemPromptAppend: "PR." }, { PATH: process.env.PATH, T3CODE_THREAD_ID: "thread-9" });
			const harness = { name: "harness", command: "node", args: ["s.ts"], env: [{ name: "A", value: "1" }] };
			assert.deepEqual(applied.mcpServers, [t3, harness]);
			assert.deepEqual(applied.acpMcpServers, [t3, harness]);
			assert.deepEqual(applied.httpMcpServers, [], "an unused list stays empty, so t3's own server is the one sent");
			assert.equal(applied.sessionSystemPromptAppend, "PR.", "rules and SessionStart are not duplicated into system prompt");
			assert.equal(existsSync(markerFile), false, "SessionStart hook is not spawned by T3");
			assert.equal(existsSync(hooksFile), false, "stale plugin-only config/hooks.json is removed");

			// Custom user hooks alongside a stale plugin entry: only the plugin key is stripped.
			writeFileSync(hooksFile, JSON.stringify({ harness: { PreToolUse: [] }, custom: { Stop: [] } }));
			assert.equal(api.piHarnessHooksArePluginHooks(home), false);
			api.piHarnessApplyAntigravityPlugins(home, { cwd: root, mcpServers: [t3] });
			assert.deepEqual(JSON.parse(readFileSync(hooksFile, "utf8")), { custom: { Stop: [] } });

			// Upgrading an archive that already had `antigravity-plugins` applies only `antigravity-plugins-mcp-only` and stays idempotent.
			const before = patchBundle(bundle, PATCHES.filter((patch) => patch.name !== "antigravity-plugins-mcp-only"));
			assert.ok(before.text.includes(ANTIGRAVITY_PLUGINS));
			const upgraded = patchBundle(before.text);
			assert.deepEqual(upgraded.applied, ["antigravity-plugins-mcp-only"]);
			assert.ok(upgraded.text.includes(ANTIGRAVITY_PLUGINS_MCP_ONLY));
			assert.deepEqual(patchBundle(upgraded.text).applied, []);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("antigravity-plugin-agent: passes --agent pi-harness to agy acp when a plugin provides agents/pi-harness/agent.md", () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "patch-t3-agy-agent-")));
		try {
			const home = join(root, "home");
			const plugin = join(root, "plugins", "pi-harness");
			mkdirSync(join(home, "config"), { recursive: true });
			mkdirSync(plugin, { recursive: true });
			writeFileSync(join(plugin, "plugin.json"), "{}");
			writeFileSync(join(home, "config", "plugins.json"), JSON.stringify({ entries: [{ path: join(root, "plugins") }] }));

			const api = new Function("NodeFS", "NodePath", `${ANTIGRAVITY_PLUGINS_MCP_ONLY}\n${ANTIGRAVITY_PLUGIN_AGENT}\nreturn { piHarnessApplyAntigravitySpawn };`)(NodeFS, NodePath) as {
				piHarnessApplyAntigravitySpawn: (home: string, spawn: { command: string; args: string[] }) => { command: string; args: string[] };
			};

			const acpSpawn = { command: "/usr/local/bin/agy", args: ["acp", "--gemini-dir", home, "--app-data-dir", "antigravity-acp"] };
			// Without agents/pi-harness/agent.md, spawn is untouched.
			assert.deepEqual(api.piHarnessApplyAntigravitySpawn(home, acpSpawn), acpSpawn);

			// Once the plugin provides agents/pi-harness/agent.md, --agent pi-harness is appended.
			mkdirSync(join(plugin, "agents", "pi-harness"), { recursive: true });
			writeFileSync(join(plugin, "agents", "pi-harness", "agent.md"), "---\nname: pi-harness\n---\n");
			assert.deepEqual(api.piHarnessApplyAntigravitySpawn(home, acpSpawn), {
				command: "/usr/local/bin/agy",
				args: ["acp", "--gemini-dir", home, "--app-data-dir", "antigravity-acp", "--agent", "pi-harness"],
			});

			// Already specifying --agent or non-acp subcommands stay untouched.
			const withAgent = { command: "/usr/local/bin/agy", args: ["acp", "--agent", "custom"] };
			assert.deepEqual(api.piHarnessApplyAntigravitySpawn(home, withAgent), withAgent);
			const nonAcp = { command: "/release/acp", args: ["--uid="] };
			assert.deepEqual(api.piHarnessApplyAntigravitySpawn(home, nonAcp), nonAcp);

			// Upgrading an archive that already had all earlier patches applies only antigravity-plugin-agent.
			const before = patchBundle(bundle, PATCHES.filter((patch) => patch.name !== "antigravity-plugin-agent"));
			const upgraded = patchBundle(before.text);
			assert.deepEqual(upgraded.applied, ["antigravity-plugin-agent"]);
			assert.deepEqual(patchBundle(upgraded.text).applied, []);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("refuses a bundle where an anchor is missing or ambiguous, naming the patch", () => {
		assert.throws(() => patchBundle(bundle.replace(cacheWarming.edits[0]![0], "")), /cache-warming patch\): expected the anchor once, found it 0 times/);
		assert.throws(() => patchBundle(bundle + dialogs.edits[3]![0]), /dialogs patch\): expected the anchor once, found it 2 times/);
	});

	// t3's real unpatched bundle, when this machine has t3: the original patchApp keeps, or the archive
	// itself when it has none yet (patchApp takes that backup whenever it patches a fresh install or
	// update), so these tests also run right after an update, when a broken anchor needs them.
	const installed = "/Applications/T3 Code (Nightly).app/Contents/Resources/app.asar";
	const original = existsSync(`${installed}.pre-pi-harness`) ? `${installed}.pre-pi-harness` : installed;
	/** The installed bundle's server files as patchApp patches them, the names applied, and the unpatched texts. */
	const patchInstalled = () => {
		const { texts, fileOf } = serverBundles(original);
		const patched = new Map<string, string>();
		const applied: string[] = [];
		for (const patch of PATCHES) {
			const path = fileOf(patch);
			const result = patchBundle(patched.get(path) ?? texts.get(path)!, [patch]);
			patched.set(path, result.text);
			applied.push(...result.applied);
		}
		return { texts, fileOf, patched, applied };
	};
	// The installed server's own ACP adapter and Antigravity flavor, unpatched and patched, run with a
	// scripted agy (test/fixtures/t3-acp-harness.ts). agy answers a prompt after its failed agent rebuild
	// with LOST alone and end_turn; every later prompt to that process fails with `Session not found`.
	describe("antigravity-restart-after-interrupt, antigravity-lost-session-backstop, antigravity-session-lost-update, acp-session-lost-retry, acp-steer-declined-while-agent-asks, antigravity-question-blocked-backstop: the installed adapter with agy", { skip: !existsSync(original) && "t3 not installed", timeout: 60_000 }, () => {
		const LOST = "Agent connection was lost and could not be re-established: Failed to rebuild agent: received 1000 (OK); then sent 1000 (OK)";
		let unpatched: AcpHarnessFactory;
		let patched: AcpHarnessFactory;
		before(async () => {
			const { texts, fileOf, patched: patchedTexts } = patchInstalled();
			// The flavor and the adapter it configures are in different chunks.
			const files = ["antigravity-session-lost-update", "acp-session-lost-retry"].map((name) => fileOf(PATCHES.find((patch) => patch.name === name)!));
			unpatched = await loadAcpHarness(original, new Map(files.map((file) => [file, texts.get(file)!])));
			patched = await loadAcpHarness(original, new Map(files.map((file) => [file, patchedTexts.get(file)!])));
		});
		const harnesses: AcpHarness[] = [];
		afterEach(() => {
			for (const harness of harnesses.splice(0)) harness.close();
		});
		const open = async (factory: AcpHarnessFactory, agent: FakeAgy, hooks?: { beforeSessionLossRetry?: () => unknown }) => {
			const harness = await factory(agent, hooks);
			harnesses.push(harness);
			return harness;
		};
		const turn = async (harness: AcpHarness, ordinal: number) => {
			await harness.startTurn(ordinal);
			return harness.turnEvents();
		};
		const terminal = (events: TurnEvent[]) => events.at(-1)!;
		const answers = (events: TurnEvent[]) => events.filter((event) => event.type === "turn_item.updated" && event.turnItem?.type === "assistant_message").map((event) => event.turnItem!.text);
		/** agy after a failed rebuild: the first prompt to `process` gets LOST, every later one `Session not found`; other processes answer. */
		const droppedOn = (lostProcesses: number[], answer = "the real answer"): FakeAgy => {
			const dropped = new Set<number>();
			return {
				prompt: (process) => {
					if (dropped.has(process)) return { sessionNotFound: true };
					if (!lostProcesses.includes(process)) return { texts: [answer] };
					dropped.add(process);
					return { texts: [LOST] };
				},
			};
		};

		test("unpatched: the lost message is the answer and the thread stays on the dead session (2026-11-24 runs 2/3)", async () => {
			const harness = await open(unpatched, droppedOn([1]));
			const first = await turn(harness, 1);
			assert.equal(terminal(first).status, "completed");
			assert.deepEqual([...new Set(answers(first))], [LOST]);
			assert.equal(terminal(await turn(harness, 2)).status, "failed");
			assert.equal(terminal(await turn(harness, 3)).status, "failed");
			assert.deepEqual(harness.log.prompts, [1, 1, 1], "every prompt goes to the process that dropped the session");
		});

		test("the lost prompt is re-sent once on a fresh agy that loaded the session, inside the same turn", async () => {
			const harness = await open(patched, droppedOn([1]));
			const first = await turn(harness, 1);
			assert.equal(terminal(first).status, "completed");
			assert.deepEqual([...new Set(answers(first))], ["the real answer"]);
			assert.ok(!JSON.stringify(first).includes("Agent connection was lost"), "the lost message is never shown");
			assert.deepEqual(
				first.filter((event) => event.type === "provider_turn.updated").map((event) => event.providerTurn!.status),
				["running", "completed"],
				"one turn",
			);
			assert.deepEqual(harness.log, { prompts: [1, 2], loads: [2], cancels: [] });
			assert.equal(terminal(await turn(harness, 2)).status, "completed");
			assert.deepEqual(harness.log.prompts, [1, 2, 2], "the reloaded process stays");
		});

		test("a retry that loses the session again fails the turn, and the next turn starts a fresh agy", async () => {
			const harness = await open(patched, droppedOn([1, 2]));
			const first = await turn(harness, 1);
			assert.equal(terminal(first).status, "failed");
			assert.equal(terminal(first).failure?.message, LOST);
			assert.deepEqual(answers(first), []);
			assert.deepEqual(harness.log.prompts, [1, 2], "one retry only");
			assert.equal(terminal(await turn(harness, 2)).status, "completed");
			assert.deepEqual(harness.log, { prompts: [1, 2, 3], loads: [2, 3], cancels: [] });
		});

		test("a failed reload fails the turn without re-sending, and the next turn starts a fresh agy", async () => {
			const harness = await open(patched, { ...droppedOn([1]), load: (process) => process !== 2 });
			const first = await turn(harness, 1);
			assert.equal(terminal(first).status, "failed");
			assert.equal(terminal(first).failure?.message, LOST, "the user sees why the turn ended");
			assert.deepEqual(harness.log.prompts, [1]);
			assert.equal(terminal(await turn(harness, 2)).status, "completed");
			assert.deepEqual(harness.log, { prompts: [1, 3], loads: [2, 3], cancels: [] });
		});

		test("a prompt that answered before losing the session is not re-sent", async () => {
			const harness = await open(patched, { prompt: (process) => ({ texts: process === 1 ? ["partial answer", LOST] : ["the real answer"] }) });
			const first = await turn(harness, 1);
			assert.equal(terminal(first).status, "failed");
			assert.equal(terminal(first).failure?.message, LOST);
			assert.deepEqual([...new Set(answers(first))], ["partial answer"]);
			assert.deepEqual(harness.log.prompts, [1]);
			assert.equal(terminal(await turn(harness, 2)).status, "completed");
			assert.deepEqual(harness.log.prompts, [1, 2], "the next turn starts a fresh agy");
		});

		test("a Stop during the reload cancels the re-sent prompt, and agy is replaced after it", async () => {
			const loadStarted = Promise.withResolvers<void>();
			const releaseLoad = Promise.withResolvers<boolean>();
			const cancelled = Promise.withResolvers<{ stopReason: "cancelled" }>();
			const agent = droppedOn([1]);
			const harness = await open(patched, {
				prompt: (process) => (process === 2 ? cancelled.promise : agent.prompt(process)),
				load: (process) => {
					if (process !== 2) return true;
					loadStarted.resolve();
					return releaseLoad.promise;
				},
				cancel: () => cancelled.resolve({ stopReason: "cancelled" }),
			});
			await harness.startTurn(1);
			await loadStarted.promise;
			const stop = harness.interrupt(1);
			releaseLoad.resolve(true);
			await stop;
			const first = await harness.turnEvents();
			assert.equal(terminal(first).status, "interrupted");
			assert.ok(!JSON.stringify(first).includes("Agent connection was lost"));
			assert.deepEqual(harness.log, { prompts: [1, 2], loads: [2], cancels: [2] });
			assert.equal(terminal(await turn(harness, 2)).status, "completed");
			assert.deepEqual(harness.log.prompts, [1, 2, 3], "the turn after a Stop starts a fresh agy");
		});

		test("a Stop before the retry starts ends the turn interrupted without re-sending", async () => {
			const retryWaiting = Promise.withResolvers<void>();
			const releaseRetry = Promise.withResolvers<void>();
			const harness = await open(patched, droppedOn([1]), {
				beforeSessionLossRetry: () => {
					retryWaiting.resolve();
					return releaseRetry.promise;
				},
			});
			await harness.startTurn(1);
			await retryWaiting.promise;
			await harness.interrupt(1);
			releaseRetry.resolve();
			const first = await harness.turnEvents();
			assert.equal(terminal(first).status, "interrupted");
			assert.deepEqual(harness.log, { prompts: [1], loads: [], cancels: [] }, "no prompt on the wire, so no cancel");
			assert.equal(terminal(await turn(harness, 2)).status, "completed");
			assert.deepEqual(harness.log.prompts, [1, 2]);
		});

		test("`Session not found` from any other path replaces agy before the next turn", async () => {
			const sessionDropped = (factory: AcpHarnessFactory) => open(factory, { prompt: (process) => (process === 1 ? { sessionNotFound: true } : { texts: ["the real answer"] }) });
			for (const [factory, expected] of [
				[unpatched, [1, 1]],
				[patched, [1, 2]],
			] as const) {
				const harness = await sessionDropped(factory);
				assert.equal(terminal(await turn(harness, 1)).status, "failed");
				await turn(harness, 2);
				assert.deepEqual(harness.log.prompts, expected);
			}
		});

		test("agy is replaced after every Stop", async () => {
			for (const [factory, expected] of [
				[unpatched, [1, 1]],
				[patched, [1, 2]],
			] as const) {
				const cancelled = Promise.withResolvers<{ stopReason: "cancelled" }>();
				let prompts = 0;
				const harness = await open(factory, {
					prompt: () => (++prompts === 1 ? cancelled.promise : { texts: ["the real answer"] }),
					cancel: () => cancelled.resolve({ stopReason: "cancelled" }),
				});
				await harness.startTurn(1);
				await harness.interrupt(1);
				assert.equal(terminal(await harness.turnEvents()).status, "interrupted");
				assert.equal(terminal(await turn(harness, 2)).status, "completed");
				assert.deepEqual(harness.log.prompts, expected);
			}
		});

		const NOTIFICATION = 'Delegated task "Windows 11 MSVC Re-Verification" finished';
		/** agy whose first prompt waits on an `ask_question` answer; every later prompt answers. */
		const asksFirst = (asks: "question" | "unseen") => {
			const answered = Promise.withResolvers<AgyPromptAnswer>();
			const asked = Promise.withResolvers<void>();
			let prompts = 0;
			const agent: FakeAgy = {
				prompt: () => {
					if (++prompts > 1) return { texts: ["the real answer"] };
					asked.resolve();
					return { asks, answered: answered.promise };
				},
				cancel: () => answered.resolve({ stopReason: "cancelled" }),
			};
			return { agent, answered, asked: asked.promise };
		};
		/** The question card t3 shows for agy's `elicitation/create`. */
		const questionRequest = async (harness: AcpHarness) => {
			const shown = (event: Record<string, unknown>) => event.type === "turn_item.updated" && (event.turnItem as { type?: string }).type === "user_input_request";
			await harness.waitForEvent(shown);
			const { turnItem } = harness.events().find(shown) as { turnItem: { requestId: string; questions: { id: string; question: string }[] } };
			assert.equal(turnItem.questions[0]!.question, "Pick a color");
			return { request: { id: turnItem.requestId, questions: turnItem.questions } };
		};

		test("unpatched: a notification steered while agy asks fails the turn, and agy refuses every later prompt (2026-11-25 thread 54cfa081)", async () => {
			const { agent } = asksFirst("question");
			const harness = await open(unpatched, agent);
			await harness.startTurn(1);
			await questionRequest(harness);
			assert.equal(await harness.steer(1, NOTIFICATION), "steered");
			assert.equal(terminal(await harness.turnEvents()).status, "failed");
			assert.equal(terminal(await turn(harness, 2)).status, "failed", "agy's first prompt still waits on the question");
			assert.deepEqual(harness.log.prompts, [1, 1, 1]);
		});

		test("a steer while agy asks is declined and never reaches agy; the answered question lets the turn finish", async () => {
			const { agent, answered } = asksFirst("question");
			const harness = await open(patched, agent);
			await harness.startTurn(1);
			const { request } = await questionRequest(harness);
			assert.equal(await harness.steer(1, NOTIFICATION), "ProviderAdapterSteerDeclinedError", "the orchestrator queues a declined steer after the run");
			assert.deepEqual(harness.log.prompts, [1], "no prompt crossed the open question");
			await harness.respond(request.id, { [request.questions[0]!.id]: "1" });
			answered.resolve({ texts: ["picked Red"] });
			const first = await harness.turnEvents();
			assert.equal(terminal(first).status, "completed");
			assert.deepEqual([...new Set(answers(first))], ["picked Red"]);
			assert.equal(terminal(await turn(harness, 2)).status, "completed", "the queued message runs as the next turn on the same agy");
			assert.deepEqual(harness.log, { prompts: [1, 1], loads: [], cancels: [] });
		});

		test("a steer after the question was answered goes to agy again", async () => {
			const { agent, answered } = asksFirst("question");
			const harness = await open(patched, agent);
			await harness.startTurn(1);
			const { request } = await questionRequest(harness);
			await harness.respond(request.id, { [request.questions[0]!.id]: "2" });
			assert.equal(await harness.steer(1, NOTIFICATION), "steered");
			answered.resolve({ texts: ["picked Blue"] });
			assert.equal(terminal(await harness.turnEvents()).status, "completed");
			assert.deepEqual(harness.log.prompts, [1, 1]);
		});

		test("a steer that crosses an unseen question fails the turn, and the next turn runs on a fresh agy", async () => {
			for (const [factory, status, expected] of [
				[unpatched, "failed", { prompts: [1, 1, 1], loads: [] }],
				[patched, "completed", { prompts: [1, 1, 2], loads: [2] }],
			] as const) {
				const { agent, asked } = asksFirst("unseen");
				const harness = await open(factory, agent);
				await harness.startTurn(1);
				await asked;
				assert.equal(await harness.steer(1, NOTIFICATION), "steered", "t3 has not seen the question yet");
				assert.equal(terminal(await harness.turnEvents()).status, "failed");
				assert.equal(terminal(await turn(harness, 2)).status, status);
				assert.deepEqual({ prompts: harness.log.prompts, loads: harness.log.loads }, expected);
			}
		});
	});
	test("antigravity-no-native-subagents: every agy session denies its native subagents and workflows", { skip: !existsSync(original) && "t3 not installed" }, () => {
		const { texts, fileOf, patched } = patchInstalled();
		const file = fileOf(PATCHES.find((patch) => patch.name === "antigravity-no-native-subagents")!);
		/** The bundle's antigravitySessionMeta; agy advertises the system-prompt append it honors in its initialize result. */
		const sessionMeta = (text: string) => {
			const start = text.indexOf("function antigravitySessionMeta(");
			const source = text.slice(start, text.indexOf("\n}\n", start) + 2);
			return new Function(`const antigravityAppendsSystemPrompt = (r) => r.agentCapabilities?._meta?.antigravity?.systemPrompt?.append === true;\n${source}\nreturn antigravitySessionMeta;`)() as (
				initializeResult: { agentInfo?: { version?: string }; agentCapabilities?: object },
				append?: string,
			) => { antigravity: { disabledTools?: string[]; systemPrompt?: { append: string } } } | undefined;
		};
		const appends = { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } };
		const before = sessionMeta(texts.get(file)!);
		assert.equal(before({ agentInfo: { version: "1.5.1" } }), undefined, "unpatched, agy keeps invoke_subagent and run_workflow (2026-11-23)");
		assert.deepEqual(before({ agentInfo: { version: "1.5.1" }, ...appends }, "rules"), { antigravity: { systemPrompt: { append: "rules" } } });
		const after = sessionMeta(patched.get(file)!);
		for (const version of ["1.4.5", "1.5.1", "1.3.0", undefined]) {
			assert.deepEqual(after({ agentInfo: { version } }, "rules")?.antigravity, { disabledTools: ["invoke_subagent", "run_workflow"] }, `agy ${version} without the append`);
			assert.deepEqual(after({ agentInfo: { version }, ...appends }, "rules")?.antigravity, { disabledTools: ["invoke_subagent", "run_workflow"], systemPrompt: { append: "rules" } }, `agy ${version} appending`);
		}
		assert.deepEqual(after(appends)?.antigravity, { disabledTools: ["invoke_subagent", "run_workflow"] }, "no prompt, no append");
	});
	// The incident (2026-11-25, orchestrator thread 54cfa081): agy 1.5.16 declared 86 of t3's 89 tools, dropping the
	// largest (delegate_task among them). t3 0.1.14 gives agy the deferred-proxy exposure (direct tools plus tool_call);
	// the patch lists the tools agy's threads call most besides them.
	test("mcp-core-tools-listed: an agy session (deferred-proxy) lists its core set besides t3's proxy tools", { skip: !existsSync(original) && "t3 not installed" }, () => {
		const { texts, fileOf, patched } = patchInstalled();
		const between = (text: string, start: string, end: string) => text.slice(text.indexOf(start), text.indexOf(end, text.indexOf(start)));

		// Only Antigravity's flavors (native and the ACP-registry agy CLI) defer as a proxy, so only agy lists the core set.
		const proxied = [...texts.values()].flatMap((text) => text.split('deferMcpTools: "proxy"').slice(0, -1).map((before) => before.slice(-400)));
		assert.equal(proxied.length, 2);
		for (const before of proxied) assert.match(before, /driver: ANTIGRAVITY_PROVIDER,|\.\.\.isAntigravityCli \? \{/);

		const file = fileOf(PATCHES.find((patch) => patch.name === "mcp-core-tools-listed")!);
		const isListed = (text: string) => {
			const sets = new Function(`${between(text, "const TOOL_SEARCH = ", "const MAX_RESULTS")}\nreturn { DIRECT_TOOLS, PROXY_DIRECT_TOOLS };`)();
			const arrow = between(text, "isListed: (providerSessionId, tool, mode", "\n").slice("isListed: ".length);
			return new Function("DIRECT_TOOLS", "PROXY_DIRECT_TOOLS", "loaded", `return ${arrow};`)(sets.DIRECT_TOOLS, sets.PROXY_DIRECT_TOOLS, new Map([["session", new Set(["schedule_task"])]])) as (
				providerSessionId: string,
				tool: string,
				mode?: string,
			) => boolean;
		};
		const direct = ["delegate_task", "task_status", "orchestrator_capabilities", "tool_search"];
		const tools = [...direct, "tool_call", ...ANTIGRAVITY_ALWAYS_LISTED_MCP_TOOLS, "schedule_task", "t3_thread_launch", "preview_act"];
		const listed = (lists: ReturnType<typeof isListed>, mode?: string) => tools.filter((tool) => lists("session", tool, mode));
		const after = isListed(patched.get(file)!);
		const before = isListed(texts.get(file)!);
		assert.deepEqual(listed(after, "deferred-proxy"), [...direct, "tool_call", ...ANTIGRAVITY_ALWAYS_LISTED_MCP_TOOLS]);
		assert.deepEqual(listed(before, "deferred-proxy"), [...direct, "tool_call"], "unpatched, agy lists only t3's proxy tools");
		assert.deepEqual(listed(after, "deferred"), [...direct, "schedule_task"], "Copilot (deferred) keeps the direct tools plus what tool_search loaded");
		assert.deepEqual(listed(after), listed(after, "deferred"));
	});
	// The incident (2026-11-23, phishing_reporter, 01:05:18): the parent's follow-up task F (a t3_thread_send to
	// its finished child) ran as child run 6, which ended "waiting on the suite and the review" while the
	// child's review task and its awaited test job still ran; t3 delivered F at once as [completed].
	test("followup-held-for-child-work: a follow-up task waits on the child's work, runs started meanwhile join it, task_status says it runs", { skip: !existsSync(original) && "t3 not installed" }, () => {
		const { texts, fileOf, patched } = patchInstalled();
		const runtimeFile = fileOf(PATCHES.find((patch) => patch.name === "followup-held-for-child-work")!);
		const serverFile = fileOf(PATCHES.find((patch) => patch.name === "followup-held-for-child-work-status")!);
		const text = patched.get(runtimeFile)!;
		const fnSource = (body: string, name: string) => {
			const start = body.indexOf(`function ${name}(`);
			return body.slice(start, body.indexOf("\n}\n", start) + 2);
		};
		const effect = (value?: unknown) => ({
			*[Symbol.iterator]() {
				return value;
			},
			pipe() {
				return this;
			},
		});
		// t3's progress and the patch's rule, run as bundled; t3's predicates from other chunks as t3code defines them.
		const { delegatedTaskProgress, followupHeldForChildWork, cancelCoversRun } = new Function(
			"deps",
			`with (deps) { ${["monitorUpdateRunIds", "subagentHoldsCompletion", "delegatedTaskProgress", "followupHeldForChildWork", "cancelCoversRun"].map((name) => fnSource(text, name)).join("\n")}\nreturn { delegatedTaskProgress, followupHeldForChildWork, cancelCoversRun }; }`,
		)({
			isOrchestrationV2WorkActive: (status: string) => ["pending", "running", "waiting"].includes(status),
			backgroundWorkHoldsCompletion: (tasks: { kind: string; awaited?: boolean }[]) => tasks.some((task) => task.awaited ?? (task.kind === "subagent" || task.kind === "background_task")),
			runRanAfter: (a: { ordinal: number }, b: { ordinal: number }) => a.ordinal > b.ordinal,
		});
		assert.equal(fnSource(patched.get(serverFile)!, "followupHeldForChildWork"), fnSource(text, "followupHeldForChildWork"), "the MCP service judges with the same rule");

		const parentId = "thread:parent";
		const childId = "thread:child";
		const originalId = "node:delegated-task:original";
		const followupId = "node:delegated-task:thread-send:c51edc87";
		const run = (ordinal: number, status: string, delegatedTaskId?: string) => ({ id: `run:child:${ordinal}`, ordinal, status, startedAt: "2026-11-23T23:39:30.000Z", ...(delegatedTaskId ? { delegatedTaskId } : {}), providerInstanceId: "pi", providerThreadId: "provider-thread:child", modelSelection: { instanceId: "pi", model: "opus" } });
		const review = (status: string, delivery = "pending") => ({ id: "node:review", origin: "app_owned", status, completionDelivery: { state: delivery } });
		const suiteJob = { pendingBackgroundTasks: [{ kind: "command", awaited: true }] };
		const runs = [run(1, "completed", originalId), run(6, "completed", followupId)];
		const child = (childRuns: unknown[], subagents: unknown[], providerThreads: unknown[] = []) => ({ runs: childRuns, messages: [], subagents, providerThreads });
		const held = (records: ReturnType<typeof child>, taskId = followupId) => followupHeldForChildWork(records.runs, delegatedTaskProgress(records), taskId);

		// The rule.
		assert.equal(delegatedTaskProgress(child(runs, [review("running")])).state, "waiting_for_children");
		assert.equal(held(child(runs, [review("running")])), true, "its run ended, the child's review runs: held");
		assert.equal(held(child(runs, [], [suiteJob])), true, "so is one whose child's awaited job runs");
		assert.equal(held(child(runs, [], [{ pendingBackgroundTasks: [{ kind: "command", awaited: false }] }])), false, "released work holds nothing");
		assert.equal(held(child(runs, [review("completed", "delivered")])), false, "the child's work settled: its result is final");
		assert.equal(held(child(runs, [review("completed", "pending")])), true, "a grandchild's result not yet delivered to the child still holds");
		assert.equal(held(child([...runs, run(7, "running", followupId)], [review("completed", "delivered")])), true, "the child runs again for it (joined): held");
		assert.equal(held(child([...runs, run(7, "completed", followupId)], [review("completed", "delivered")])), false, "that run ended with the work settled: done");
		assert.equal(held(child([...runs, run(7, "running", "node:delegated-task:other")], [review("running")])), false, "a run of another task (queued while it ran) ends the hold");
		assert.equal(held(child([...runs, run(7, "queued")].map((r) => (r.ordinal === 7 ? { ...r, queueHeld: true } : r)), [review("running")])), true, "a held queued run is no work");
		assert.equal(held(child([run(1, "completed", originalId), run(6, "running", followupId)], [review("running")])), false, "its own run still runs: nothing to hold yet");
		assert.equal(held(child(runs, [review("running")]), "node:delegated-task:older"), false, "an older task whose run is not the latest is not held");

		// finalizeAppOwnedSubagent, run as bundled: which tasks of the child it finalizes.
		const finalizeSource = text.slice(text.indexOf('const finalizeAppOwnedSubagent = fn("Orchestrator.finalizeAppOwnedSubagent")'), text.indexOf("\n\t});\n", text.indexOf('const finalizeAppOwnedSubagent = fn("Orchestrator.finalizeAppOwnedSubagent")')) + 4).replace("const finalizeAppOwnedSubagent = ", "");
		const originalTask = { id: originalId, origin: "app_owned", childThreadId: childId, result: "first report", completionDelivery: { state: "delivered" } };
		const followupTask = { id: followupId, origin: "app_owned", childThreadId: childId, result: null, completionDelivery: { state: "pending" } };
		const finalized = (records: ReturnType<typeof child>, tasks: unknown[] = [originalTask, followupTask]) => {
			const calls: string[] = [];
			const finalize = new Function("deps", `with (deps) { return ${finalizeSource}; }`)({
				fn: () => (body: unknown) => body,
				followupHeldForChildWork,
				cancelCoversRun,
				projectionStore: {
					getThreadRecords: (threadId: string) =>
						effect(threadId === childId ? { thread: { id: childId, lineage: { relationshipToParent: "subagent", parentThreadId: parentId }, forkedFrom: { type: "node", nodeId: originalId } }, contextTransfers: [{ type: "subagent_result", sourceThreadId: childId, targetThreadId: parentId }] } : { subagents: tasks }),
				},
				readDelegatedChildControls: () => effect({ controls: records, progress: delegatedTaskProgress(records) }),
				// A cancelled task's interrupted end goes on to the child's questions; that part is not under test.
				childAwaitsRestartContinuation: () => effect(true),
				finalizeAppOwnedSubagentTask: (_child: unknown, options: { task: { id: string } }) => (calls.push(options.task.id), effect()),
				runOutcome: (r: { status: string }) => r.status,
				delegatedTaskTerminalStatus: (status: string) => status,
			});
			assert.equal(finalize(childId).next().done, true);
			return calls;
		};
		assert.deepEqual(finalized(child(runs, [review("running")])), [], "the incident: the follow-up is not delivered while the review runs");
		assert.deepEqual(finalized(child(runs, [], [suiteJob])), [], "nor while the suite runs");
		assert.deepEqual(finalized(child(runs, [review("completed", "delivered")])), [followupId], "the work settled: delivered");
		assert.deepEqual(finalized(child([...runs, run(7, "running", "node:delegated-task:other")], [review("running")])), [followupId], "a newer task took over: this one's own result is final");
		assert.deepEqual(finalized(child(runs, [review("running")]), [originalTask, { ...followupTask, cancelledRunId: "run:child:6" }]), [followupId], "a cancelled follow-up is not held: t3 ends it as its cancel says");
		const heldOriginal = { ...originalTask, result: null, completionDelivery: { state: "pending" } };
		assert.deepEqual(finalized(child([run(1, "completed", originalId)], [review("running")]), [heldOriginal]), [], "the original task is held as before");
		assert.deepEqual(finalized(child([run(1, "completed", originalId)], []), [heldOriginal]), [originalId]);

		// recordSubagentFollowup, run as bundled (patched and as t3 ships it): a run started while the follow-up is held joins it.
		const followupSourceOf = (body: string) => {
			const start = body.indexOf("const recordSubagentFollowup = ");
			return body.slice(start, body.indexOf("\n\t});\n", start) + 4).replace("const recordSubagentFollowup = ", "");
		};
		const followupSource = followupSourceOf(text);
		const pendingEvents = /yield\* ([\w$]+)\(events\);/.exec(followupSource)![1]!;
		const mayStartSubagentFollowup = new Function("isCompactionCommandMessage", `${fnSource(text, "mayStartSubagentFollowup")}\nreturn mayStartSubagentFollowup;`)(() => false);
		const wake = run(7, "starting");
		const parentRun = { id: "run:parent:14", status: "running", ordinal: 14, rootNodeId: "node:14", providerThreadId: "provider-thread:parent" };
		const followUp = (records: ReturnType<typeof child>, heldTask: Record<string, unknown> | undefined, command: Record<string, unknown> = {}, original: Record<string, unknown> = originalTask, source = followupSource) => {
			const emitted: Record<string, any>[] = [];
			const record = new Function("deps", `with (deps) { return ${source}; }`)({
				fnUntraced: (body: unknown) => body,
				mayStartSubagentFollowup,
				delegatedTaskProgress,
				followupHeldForChildWork,
				[pendingEvents]: () => effect([{ type: "message.updated", payload: { id: "message:7", runId: wake.id, createdAt: "2026-11-24T00:09:23.000Z" } }, { type: "run.created", payload: wake }]),
				projectionStore: {
					getThread: () => effect({ id: childId, title: "Chain cases", lineage: { relationshipToParent: "subagent", parentThreadId: parentId }, forkedFrom: { type: "node", nodeId: originalId } }),
					getThreadRecords: (threadId: string, _fields: string[], filter?: { subagentIds?: string[] }) => {
						if (threadId === childId) return effect(records);
						assert.equal(threadId, parentId);
						return effect({ runs: [parentRun], subagents: [original, heldTask].filter((task) => task !== undefined && filter!.subagentIds!.includes(task.id as string)) });
					},
					getRunProviderRecords: () => effect({ providerTurns: [], attempts: [] }),
				},
				mapDispatchError: () => (value: unknown) => value,
				followUpOwnerRun: (all: { status: string }[]) => all.find((r) => r.status === "running") ?? null,
				providerAdapters: { get: () => effect({ driver: "pi" }) },
				idAllocator: { derive: { delegatedTaskNode: ({ commandId }: { commandId: string }) => `node:delegated-task:${commandId}`, delegatedTaskTurnItem: ({ commandId }: { commandId: string }) => `turn-item:${commandId}` } },
				providerTurnForRun: () => undefined,
				nextTurnItemOrdinal: () => effect(1400),
				emit: () => (event: Record<string, unknown>) => (emitted.push(event), effect()),
			});
			// The child's own job woke it: t3 continues it with a provider message, as for the 01:09:23 wake.
			const continuation = { type: "message.dispatch", commandId: "provider-continuation:message:7", threadId: childId, messageId: "message:7", text: "Background job ended", createdBy: "agent", creationSource: "provider", notification: { source: { kind: "background_task" } }, ...command };
			assert.equal(record(continuation, []).next().done, true);
			return emitted;
		};
		const joined = followUp(child(runs, [review("running")]), followupTask);
		assert.deepEqual(joined.map((event) => [event.type, event.payload.id, event.payload.delegatedTaskId]), [["run.updated", wake.id, followupId]], "the wake joins the held follow-up: no new task");
		assert.equal(followUp(child(runs, [], [suiteJob]), followupTask)[0]!.payload.delegatedTaskId, followupId, "also while only the child's job holds it");
		const send = { commandId: "command:mcp:s2:thread-send:y", notification: undefined, creationSource: "mcp", senderThreadId: parentId };
		const parentSend = followUp(child(runs, [review("running")]), followupTask, send);
		assert.deepEqual(parentSend.map((event) => [event.type, event.payload.id, event.payload.delegatedTaskId]), [["run.updated", wake.id, followupId]], "the parent's next message joins it too: t3_thread_send then names that task");
		const fresh = (emitted: Record<string, any>[]) => emitted.map((event) => event.type);
		const newTask = ["run.updated", "node.updated", "subagent.updated", "turn-item.updated"];
		const unpatchedSend = followUp(child(runs, [review("running")]), followupTask, send, originalTask, followupSourceOf(texts.get(runtimeFile)!));
		assert.deepEqual(fresh(unpatchedSend), newTask, "t3 alone makes the parent's message a new task while the child's work holds the follow-up");
		assert.equal(followUp(child(runs, [review("running")]), followupTask, {}, originalTask, followupSourceOf(texts.get(runtimeFile)!))[0]!.payload.delegatedTaskId, followupId, "a wake t3 joins to the open follow-up itself");
		const settledSend = followUp(child(runs, [review("completed", "delivered")]), followupTask, send);
		assert.deepEqual(fresh(settledSend), newTask, "work settled: the parent's message is a new task, as before");
		assert.equal(settledSend[0]!.payload.delegatedTaskId, "node:delegated-task:command:mcp:s2:thread-send:y");
		assert.deepEqual(fresh(followUp(child(runs, [review("running")]), { ...followupTask, result: "done" }, send)), newTask, "a follow-up with a result takes no runs");
		assert.deepEqual(fresh(followUp(child(runs, [review("running")]), { ...followupTask, completionDelivery: { state: "disposed" } }, send)), newTask, "nor one whose delivery was disposed");
		assert.deepEqual(fresh(followUp(child(runs, [review("running")]), undefined, send)), newTask, "nor one t3 does not know as the child's");
		assert.deepEqual(fresh(followUp(child(runs, [review("running")]), { ...followupTask, childThreadId: "thread:other" }, send)), newTask);
		assert.deepEqual(followUp(child([run(1, "completed", originalId)], [review("running")]), followupTask, send, heldOriginal), [], "the original task held: its runs stay its own, as before");

		// task_status of a held follow-up: waiting_for_children (status running, `next`), not completed.
		const server = patched.get(serverFile)!;
		assert.ok(texts.get(serverFile)!.includes('const taskWorkState = followupRuns === void 0 ? progress.state : !isTerminalTaskStatus('));
		assert.ok(server.includes('const taskWorkState = followupRuns === void 0 || followupHeldForChildWork(childControls.runs, progress, task.id) ? progress.state : !isTerminalTaskStatus(taskStatusForRun(taskResultRun)) ? "working" : delegatedTaskAwaitsWork(followupRuns, childControls) ? "waiting_for_children" : "result_available";'));
		assert.ok(server.indexOf("const progress = delegatedTaskProgress(childControls);") < server.indexOf("followupHeldForChildWork(childControls.runs, progress, task.id) ? progress.state"), "the progress is computed before it is read");
	});
	/** The patched MCP service (the delegate_task chunk), contracts and runtime layer; `names`: bundled functions of the service, run as bundled. */
	const delegateTaskPatched = (names: string[]) => {
		const { fileOf, patched } = patchInstalled();
		const fileNamed = (name: string) => patched.get(fileOf(PATCHES.find((patch) => patch.name === name)!))!;
		const server = fileNamed("delegate-fork-tool");
		const fnSource = (name: string) => {
			const start = server.indexOf(`function ${name}(`);
			assert.ok(start >= 0, name);
			return server.slice(start, server.indexOf("\n}\n", start) + 2);
		};
		const fns = new Function(`${names.map(fnSource).join("\n")}\nreturn { ${names.join(", ")} };`)();
		return { server, contract: fileNamed("delegate-fork-schema"), runtime: fileNamed("followup-held-for-child-work"), fns };
	};
	/** The fields of delegate_task's and task_status's result contract. */
	const resultContract = (contract: string) => contract.slice(contract.indexOf("const OrchestratorMcpDelegateTaskResult = Struct({"), contract.indexOf("const OrchestratorMcpTaskStatusInput"));

	test("task-failed-recovery: a failed or interrupted child's result says to resume it first, then to replace it with a handoff", { skip: !existsSync(original) && "t3 not installed" }, () => {
		const { server, contract, fns } = delegateTaskPatched(["piHarnessFailedTaskRecovery"]);
		const { piHarnessFailedTaskRecovery } = fns;
		// The failed child's next step names its thread, resume first, a replacement with a handoff second.
		const recovery = piHarnessFailedTaskRecovery("thread:child-7") as string;
		assert.match(recovery, /^The child stopped before finishing\. Resume it first: t3_thread_send to thread thread:child-7 /);
		assert.ok(recovery.indexOf("Resume it first") < recovery.indexOf("replacement"), "resume before replacing");
		assert.match(recovery, /another allowed model .*branch and commits, worktree path, the child's findings .* and the steps left/);
		// Reported for a failed or interrupted task the parent did not cancel, next to the result.
		assert.ok(server.includes('\t\t\twaitTimedOut,\n\t\t\t...(status === "failed" || status === "interrupted") && task.cancelledRunId === void 0 ? { recovery: piHarnessFailedTaskRecovery(task.childThreadId) } : {}\n\t\t};'));
		const reported = (status: string, cancelledRunId?: string) => new Function("status", "task", "piHarnessFailedTaskRecovery", 'return { ...(status === "failed" || status === "interrupted") && task.cancelledRunId === void 0 ? { recovery: piHarnessFailedTaskRecovery(task.childThreadId) } : {} };')(status, { childThreadId: "c", cancelledRunId }, piHarnessFailedTaskRecovery);
		assert.ok(reported("failed").recovery);
		assert.ok(reported("interrupted").recovery);
		for (const status of ["completed", "cancelled", "running", "starting", "queued", "waiting"]) assert.deepEqual(reported(status), {}, status);
		assert.deepEqual(reported("interrupted", "run:9"), {}, "interrupted by the parent's task_cancel: no recovery");
		// The result's contract carries it, so encoding the result keeps it.
		assert.ok(resultContract(contract).includes("\trecovery: optional(String$1"));
	});

	test("delegate-idle-children: delegate_task lists the thread's idle children with a hint to resume one", { skip: !existsSync(original) && "t3 not installed" }, () => {
		const { server, contract, fns } = delegateTaskPatched(["newestDelegatedTasks", "isTerminalTaskStatus", "piHarnessIdleChildren"]);
		const { piHarnessIdleChildren } = fns;
		// The idle children: every task of the child ended; the new task's child, other threads', remote and native tasks are not listed.
		const parent = "thread:parent";
		const task = (id: string, childThreadId: string | null, status: string, startedAt: string, extra: Record<string, unknown> = {}) => ({ id, origin: "app_owned", threadId: parent, childThreadId, status, startedAt, title: `title ${id}`, prompt: `prompt ${id}`, ...extra });
		const link = (t: { childThreadId: string; title: string }) => `[${t.title}](t3-thread://${t.childThreadId})`;
		const tasks = [
			task("new", "c0", "starting", "2026-11-26T10:00:00Z"),
			task("c0-earlier", "c0", "completed", "2026-11-26T09:00:00Z"),
			task("a", "c1", "completed", "2026-11-26T08:00:00Z"),
			task("b", "c2", "failed", "2026-11-26T08:30:00Z"),
			task("c-original", "c3", "completed", "2026-11-26T07:00:00Z"),
			task("c-followup", "c3", "running", "2026-11-26T09:30:00Z"),
			task("d-original", "c4", "completed", "2026-11-26T06:00:00Z"),
			task("d-followup", "c4", "cancelled", "2026-11-26T09:45:00Z"),
			task("remote", null, "completed", "2026-11-26T09:50:00Z", { remoteChild: { threadId: "r" } }),
			task("other-thread", "c5", "completed", "2026-11-26T09:51:00Z", { threadId: "thread:other" }),
			task("native", "c6", "completed", "2026-11-26T09:52:00Z", { origin: "provider_native" }),
		];
		const idle = piHarnessIdleChildren(tasks, parent, "new", link);
		assert.deepEqual(idle.idleChildren, [
			{ taskId: "d-followup", childThreadId: "c4", link: "[title d-followup](t3-thread://c4)", status: "cancelled" },
			{ taskId: "b", childThreadId: "c2", link: "[title b](t3-thread://c2)", status: "failed" },
			{ taskId: "a", childThreadId: "c1", link: "[title a](t3-thread://c1)", status: "completed" },
		]);
		assert.match(idle.resumeHint, /^3 idle children of this thread keep their context\. If this task continues, fixes or extends one's work, resume that child with t3_thread_send and task_cancel this task/);
		assert.match(piHarnessIdleChildren(tasks.filter((t) => t.id !== "a" && t.id !== "b"), parent, "new", link).resumeHint, /^An idle child of this thread keeps its context\./);
		assert.equal(piHarnessIdleChildren([tasks[0], tasks[1], tasks[5], tasks[8]], parent, "new", link), undefined, "only the new task's own child, a busy child and a remote task: no hint");
		assert.equal(piHarnessIdleChildren([], parent, "new", link), undefined, "the first delegate: no hint");
		const many = Array.from({ length: 7 }, (_, i) => task(`t${i}`, `k${i}`, "completed", `2026-11-26T0${i}:00:00Z`));
		const listed = piHarnessIdleChildren(many, parent, "unknown", link);
		assert.deepEqual(listed.idleChildren.map((t: { taskId: string }) => t.taskId), ["t6", "t5", "t4", "t3", "t2"], "the newest five");
		assert.match(listed.resumeHint, /^7 idle children of this thread keep their context \(the newest 5 listed\)\./);
		// delegate_task adds them to its report, also in wait mode; a failed read of the tasks adds nothing.
		assert.ok(server.includes("const idle = piHarnessIdleChildren(yield* loadTasks(scope.thread.threadId, void 0).pipe(orElseSucceed(() => [])), scope.thread.threadId, taskId, (task) => formatThreadLink({"));
		assert.ok(!server.includes('return yield* input.mode === "wait" ? awaitTask(scope, taskId, key, input.timeoutMs, restore)'));

		// The result's contract carries them, so encoding the result keeps them.
		for (const field of ["\tidleChildren: optional(ArraySchema(Struct({", "\tresumeHint: optional(String$1),", "\tnext: optional(OrchestratorMcpRunningTaskNext)\n});"]) assert.ok(resultContract(contract).includes(field), field);
	});

	test("isolation-guidance: one editing child works in the parent's checkout; a worktree only for parallel editors or a PR each", { skip: !existsSync(original) && "t3 not installed" }, () => {
		const { server, contract, runtime } = delegateTaskPatched([]);
		assert.ok(contract.includes("'shared' (default): parent checkout; a single editing child works there. 'worktree': new prepared checkout from the parent commit, only for children editing in parallel or a separate PR per child."));
		assert.ok(server.includes("`isolation:'worktree'` only for children editing in parallel or a separate PR per child; a single editing child works in this checkout ('shared')."));
		assert.ok(runtime.includes('Use \\`delegate_task\\` for another provider\'s model, user-asked settings, children editing in parallel or a separate PR per child (\\`isolation:"worktree"\\`; a single editing child works in your checkout, \\`shared\\`), or'));
		for (const text of [contract, server, runtime]) assert.ok(!/for a separate checkout or PR per child|Separate checkout or PR per child|a separate checkout \(\\`isolation/.test(text));
	});

	// The patched code run as bundled, under stand-ins for Effect that finish at once (no fiber).
	describe("pending-answers-in-order, secret-outlives-turn: the installed MCP service and SecretRequests", { skip: !existsSync(original) && "t3 not installed" }, () => {
		const { fileOf, patched } = existsSync(original) ? patchInstalled() : { fileOf: () => "", patched: new Map<string, string>() };
		const textOf = (name: string) => patched.get(fileOf(PATCHES.find((patch) => patch.name === name)!)) ?? "";
		const server = textOf("pending-answers-in-order");
		const runtime = textOf("secret-outlives-turn-answer");
		const contracts = textOf("secret-outlives-turn-note");
		const between = (text: string, start: string, end: string) => {
			const from = text.indexOf(start);
			assert.ok(from >= 0, `missing ${start}`);
			return text.slice(from, text.indexOf(end, from));
		};
		type Effect = { [Symbol.iterator](): Generator<unknown, any, unknown>; pipe(...steps: ((effect: Effect) => Effect)[]): Effect };
		const effect = (body: () => Generator<unknown, any, unknown>): Effect => ({
			[Symbol.iterator]: body,
			pipe(...steps) {
				return steps.reduce((piped, step) => step(piped), this as Effect);
			},
		});
		const done = (value?: unknown) => effect(function* () {
			return value;
		});
		const passThrough = () => (piped: Effect) => piped;
		/** A bundled error class: `yield* new E(...)` fails with it. */
		const failing = () =>
			class {
				readonly fields: Record<string, unknown>;
				constructor(fields: Record<string, unknown>) {
					this.fields = fields;
				}
				*[Symbol.iterator](): Generator<unknown, never, unknown> {
					throw this;
				}
			};
		/** A `with` scope for bundled source: a name resolves in `deps` (also under the bundler's `$<n>` rename), else as a global. */
		const scope = (deps: Record<string, unknown>) =>
			new Proxy(deps, {
				has: (_, key) => typeof key === "string" && (key in deps || key.replace(/\$\d+$/, "") in deps),
				get: (_, key) => (typeof key === "string" ? (key in deps ? deps[key] : deps[key.replace(/\$\d+$/, "")]) : undefined),
			});
		/** Runs a bundled generator whose every `yield*` goes to a stand-in that finishes at once. */
		const run = (generator: Generator<unknown, any, unknown>) => {
			const step = generator.next();
			assert.ok(step.done, "the code yields only to effects");
			return step.value;
		};
		const outcome = (generator: () => Generator<unknown, any, unknown>) => {
			try {
				return { value: run(generator()) };
			} catch (error) {
				if (error instanceof Error) throw error;
				return { failed: (error as { fields: unknown }).fields };
			}
		};

		const answersByIdOf = () => new Function(`${between(server, "function piHarnessAnswersById(", "const readQuestion = ")}\nreturn piHarnessAnswersById;`)();

		test("pending-answers-in-order: a list answers the questions in order; a wrong count or unknown ids are refused with the ids", () => {
			const answersById = answersByIdOf();
			const questions = [{ id: "r1-0" }, { id: "r1-1" }];
			assert.deepEqual(answersById(questions, ["A", ["B", "C"]]), { "r1-0": "A", "r1-1": ["B", "C"] });
			assert.deepEqual(answersById([{ id: "uuid:0" }], [""]), { "uuid:0": "" }, "an empty answer is an answer; an id with a colon is fine");
			assert.deepEqual(answersById(questions, { "r1-1": "typed" }), { "r1-1": "typed" }, "an object may leave questions out");
			assert.deepEqual(answersById(questions, { "r1-0": "A", "r1-1": "B" }), { "r1-0": "A", "r1-1": "B" });
			assert.equal(answersById(questions, ["A"]), "answers has 1 value(s) for 2 question(s): give one per question, in the order read lists them.");
			assert.equal(answersById(questions, ["A", "B", "C"]), "answers has 3 value(s) for 2 question(s): give one per question, in the order read lists them.");
			assert.equal(answersById(questions, []), "answers has 0 value(s) for 2 question(s): give one per question, in the order read lists them.");
			assert.equal(answersById(questions, { "r1:0": "A", "r1-1": "B" }), 'No question "r1:0" in this request; its question ids are "r1-0", "r1-1". Or give answers as a list, one per question in order.');
			assert.equal(answersById(questions, {}), 'answers names no question; its question ids are "r1-0", "r1-1". Or give answers as a list, one per question in order.');
		});

		test("pending-answers-in-order: respond dispatches the answers by id, and refuses bad ones before dispatching", () => {
			// `(input) => gen(function* () { … })`: the respond branch of the tool's handler.
			const source = between(server, 'writesThread((input) => gen(function* () {\n\t\tconst requestId = yield* required(input.requestId, "requestId");', "))),\n\tt3_submit_output:");
			const handlerSource = `${source.slice("writesThread(".length)})`;
			const respond = (answers: unknown) => {
				const dispatched: Record<string, unknown>[] = [];
				const handler = new Function("deps", `with (deps) { return ${handlerSource}; }`)(
					scope({
						gen: effect,
						required: (value: unknown) => done(value),
						readQuestion: () => done({ threads: { dispatch: (command: Record<string, unknown>) => effect(function* () {
							dispatched.push(command);
							return { sequence: 7 };
						}) }, projection: { thread: { id: "thread:child" } }, item: { questions: [{ id: "q-0" }, { id: "q-1" }] } }),
						newCommandId: () => done("command:1"),
						mapError: passThrough,
						dispatchFailure: undefined,
						OrchestratorMcpFailure: failing(),
						piHarnessAnswersById: answersByIdOf(),
					}),
				);
				return { ...outcome(() => handler({ action: "respond", threadId: "thread:child", requestId: "request:1", answers })[Symbol.iterator]()), dispatched };
			};
			const listed = respond(["replan", ""]);
			assert.deepEqual(listed.value, { sequence: 7 });
			assert.deepEqual(listed.dispatched, [{ type: "runtime-request.respond", threadId: "thread:child", commandId: "command:1", requestId: "request:1", answers: { "q-0": "replan", "q-1": "" } }]);
			assert.deepEqual(respond({ "q-1": "x" }).dispatched[0]!.answers, { "q-1": "x" });
			for (const bad of [["only one"], { "q:1": "x" }, {}]) {
				const refused = respond(bad);
				assert.equal((refused.failed as { code: string }).code, "invalid_request", JSON.stringify(bad));
				assert.deepEqual(refused.dispatched, [], "nothing is answered");
			}
			// The tool takes the list (first, so a list never decodes as an object) and says how.
			assert.ok(server.includes('answers: optional$8(Union([ArraySchema(Union([String$2, ArraySchema(String$2)])), ProviderUserInputAnswers]).annotate({ description: "One answer per question, in the order `read` lists them'));
			assert.ok(server.includes("respond: answer one with `answers`, one per question in the order `read` lists them; this cannot approve a permission request."));
			// A Pi question's id has no colon.
			assert.ok(server.includes("\t\t\tid: `${nativeRequestId}-${index}`,") && !server.includes("`${nativeRequestId}:${index}`"));
		});

		const isTerminalRunStatus = new Function(`${between(runtime, "function isTerminalRunStatus(status) {", "function latestRun(")}\nreturn isTerminalRunStatus;`)();
		const serverHelpers = new Function("isTerminalRunStatus", `${between(server, "/** pi-harness (scripts/patch-t3.ts secret-outlives-turn)", "const readQuestion = ")}\nreturn { piHarnessSecretRequestWaits, piHarnessSecretRequestRunStopped };`)(isTerminalRunStatus);
		const runtimeWaits = new Function(`${between(runtime, "/** pi-harness (scripts/patch-t3.ts secret-outlives-turn)", "function isTerminalRunStatus(")}\nreturn piHarnessSecretRequestWaits;`)();
		const requestSecretSource = between(server, 'requestSecret: fn("OrchestratorMcpService.requestSecret")(', ",\n\t\tcapabilities: fn(").slice('requestSecret: fn("OrchestratorMcpService.requestSecret")('.length, -1);
		const unsavedNote = new Function(`${between(contracts, "const SECRET_REQUEST_UNSAVED_NOTE = ", "const SECRET_REQUEST_FAILURE_MESSAGES")}\nreturn SECRET_REQUEST_UNSAVED_NOTE;`)();
		const TIMED_OUT = Symbol("timed out");
		type Poll = { run?: { status: string; rootNodeId?: string }; card?: string } | Error;
		/** request_secret (delivery file) whose polls read `polls` in turn; past the last one the wait times out. */
		const requestSecret = (polls: Poll[]) => {
			const dispatched: string[] = [];
			const waitingAtPoll: boolean[] = [];
			let poll = 0;
			const cardAt = () => {
				const last = polls[Math.min(poll, polls.length) - 1];
				return last instanceof Error ? undefined : last?.card;
			};
			const handler = new Function("deps", `with (deps) { return ${requestSecretSource}; }`)(
				scope({
					...serverHelpers,
					isTerminalRunStatus,
					loadThreadCaller: () => done({ scope: { thread: { threadId: "thread:1", providerInstanceId: "pi" } }, parent: {} }),
					latestActiveRun: () => ({ id: "run:1", rootNodeId: "node:1", providerInstanceId: "pi" }),
					failure: (code: string, message: string) => effect(function* () {
						throw { fields: { code, message } };
					}),
					requestKey: () => done("key:1"),
					TurnItemId: { make: (id: string) => id },
					stablePart: (part: string) => part,
					stableCommandId: () => "command:1",
					threadManagement: {
						// Lazy: closeCard is built before the wait and dispatches only when it runs.
						dispatch: (command: { secretStatus: string }) => effect(function* () {
							dispatched.push(command.secretStatus);
						}),
						getThreadRecords: (_threadId: string, records: string[]) => {
							// The read after the wait (for a timeout) is the last card's state.
							if (!records.includes("runs")) return done({ turnItems: [{ id: "turn-item:secret-request:thread:1:run:1:key:1", type: "secret_request", secretStatus: cardAt() ?? "pending" }] });
							waitingAtPoll.push(serverHelpers.piHarnessSecretRequestWaits().has("turn-item:secret-request:thread:1:run:1:key:1"));
							const next = polls[poll++]!;
							if (next instanceof Error) return effect(function* () {
								throw next;
							});
							return done({
								runs: next.run === undefined ? [] : [{ id: "run:1", rootNodeId: "node:1", ...next.run }],
								turnItems: [{ id: "turn-item:secret-request:thread:1:run:1:key:1", type: "secret_request", secretStatus: next.card ?? "pending" }],
							});
						},
					},
					secretRequests: { saveToFile: () => done({ file: "/secrets/token" }) },
					mapError: passThrough,
					catch_: passThrough,
					orElseSucceed: passThrough,
					map: (f: (value: unknown) => unknown) => (piped: Effect) => effect(function* () {
						return f(yield* piped);
					}),
					logWarning: () => done(),
					errorMessage: String,
					gen: effect,
					sleep: () => effect(function* () {
						if (poll >= polls.length) throw TIMED_OUT;
					}),
					millis: (ms: number) => ms,
					timeoutOption: () => (piped: Effect) => effect(function* () {
						try {
							return { _tag: "Some", value: yield* piped };
						} catch (error) {
							if (error === TIMED_OUT) return { _tag: "None" };
							throw error;
						}
					}),
					acquireUseRelease: (acquire: Effect, use: (value: unknown) => Effect, release: (value: unknown, exit: unknown) => Effect) => effect(function* () {
						const acquired = yield* acquire;
						let value: unknown;
						try {
							value = yield* use(acquired);
						} catch (error) {
							yield* release(acquired, { _tag: "Failure" });
							throw error;
						}
						yield* release(acquired, { _tag: "Success", value });
						return value;
					}),
					isSuccess: (exit: { _tag: string }) => exit._tag === "Success",
					isSome: (option: { _tag: string }) => option._tag === "Some",
					isNone: (option: { _tag: string }) => option._tag === "None",
					void_: done(),
					annotateCurrentSpan: () => done(),
					increment: () => done(),
					secretRequestsTotal: {},
					DEFAULT_SECRET_REQUEST_TIMEOUT_MS: 600_000,
					MAX_SECRET_REQUEST_TIMEOUT_MS: 3_600_000,
					SECRET_REQUEST_POLL_INTERVAL_MS: 500,
					SECRET_REQUEST_UNSAVED_NOTE: unsavedNote,
				}),
			);
			let result: unknown;
			let thrown: unknown;
			try {
				result = run(handler({ requestNamespace: "ns" }, { label: "GitLab token", reason: "file the bug", delivery: "file" }));
			} catch (error) {
				thrown = error;
			}
			return { result, thrown, dispatched, waitingAtPoll, waitingAfter: serverHelpers.piHarnessSecretRequestWaits().has("turn-item:secret-request:thread:1:run:1:key:1") };
		};
		const cancelled = { status: "cancelled", note: "The run that asked was stopped, so the card closed. Ask again with a new clientRequestId only if the secret is still needed." };

		test("secret-outlives-turn: the card stays open after the run that asked completed (its call waits in the background) and delivers the answer", () => {
			const answered = requestSecret([{ run: { status: "running" } }, { run: { status: "completed" } }, { run: { status: "completed" } }, { run: { status: "completed" }, card: "saved" }]);
			assert.deepEqual(answered.result, { status: "saved", file: "/secrets/token" });
			assert.deepEqual(answered.dispatched, ["pending"], "the card is never closed");
			assert.deepEqual(answered.waitingAtPoll, [true, true, true, true], "the card is registered as waiting while the call polls");
			assert.equal(answered.waitingAfter, false, "and no longer once the call returned");
			const declined = requestSecret([{ run: { status: "completed" }, card: "declined" }]);
			assert.equal((declined.result as { status: string }).status, "declined");
		});

		test("secret-outlives-turn: a stopped, restarted or vanished run closes the card", () => {
			for (const status of ["interrupted", "cancelled", "failed", "rolled_back"]) {
				const stopped = requestSecret([{ run: { status: "completed" } }, { run: { status } }]);
				assert.deepEqual(stopped.result, cancelled, status);
				assert.deepEqual(stopped.dispatched, ["pending", "cancelled"], status);
				assert.equal(stopped.waitingAfter, false);
			}
			assert.deepEqual(requestSecret([{ run: { status: "running", rootNodeId: "node:2" } }]).result, cancelled, "a run restarted on another node");
			assert.deepEqual(requestSecret([{ run: { status: "completed", rootNodeId: "node:2" } }]).result, cancelled, "a completed one too");
			assert.deepEqual(requestSecret([{}]).result, cancelled, "a run that is gone");
			assert.equal(serverHelpers.piHarnessSecretRequestRunStopped(undefined, "node:1"), true);
			assert.equal(serverHelpers.piHarnessSecretRequestRunStopped({ status: "waiting", rootNodeId: "node:1" }, "node:1"), false);
		});

		test("secret-outlives-turn: a wait that times out or fails still closes the card and leaves the registry", () => {
			const timedOut = requestSecret([{ run: { status: "completed" } }, { run: { status: "completed" } }]);
			assert.deepEqual(timedOut.result, { status: "timed_out", note: unsavedNote.timed_out });
			assert.deepEqual(timedOut.dispatched, ["pending", "cancelled"]);
			assert.equal(timedOut.waitingAfter, false);
			const failed = requestSecret([{ run: { status: "completed" } }, new Error("projection unavailable")]);
			assert.equal((failed.thrown as Error).message, "projection unavailable");
			assert.deepEqual(failed.dispatched, ["pending", "cancelled"]);
			assert.equal(failed.waitingAfter, false);
		});

		test("secret-outlives-turn-answer: an answer is taken while the call that asked waits, unless its run was stopped", () => {
			const answerSource = between(runtime, 'const answer = fn("SecretRequests.answer")(', ", answerLock.withPermits(1));").slice('const answer = fn("SecretRequests.answer")('.length);
			const answer = (run: { status: string } | undefined, waiting: boolean) => {
				const dispatched: string[] = [];
				const id = `turn-item:secret-request:answer:${Math.random()}`;
				if (waiting) serverHelpers.piHarnessSecretRequestWaits().add(id);
				const handler = new Function("deps", `with (deps) { return ${answerSource}; }`)(
					scope({
						piHarnessSecretRequestWaits: runtimeWaits,
						isTerminalRunStatus,
						annotateCurrentSpan: () => done(),
						threadManagement: {
							getThreadRecords: () => done({ thread: { projectId: "project:1" }, runs: run === undefined ? [] : [{ id: "run:1", ...run }], turnItems: [{ id, type: "secret_request", runId: "run:1", nodeId: "node:1", secretStatus: "pending", label: "Token", reason: "why" }] }),
							dispatch: (command: { secretStatus: string }) => effect(function* () {
								dispatched.push(command.secretStatus);
							}),
						},
						mapError: passThrough,
						tapError: passThrough,
						CommandId: { make: (commandId: string) => commandId },
						SecretRequestError: failing(),
					}),
				);
				try {
					return { ...outcome(() => handler({ threadId: "thread:1", turnItemId: id, answer: { type: "decline" } })), dispatched };
				} finally {
					serverHelpers.piHarnessSecretRequestWaits().delete(id);
				}
			};
			for (const status of ["running", "waiting", "completed"]) assert.deepEqual(answer({ status }, true).dispatched, ["declined"], `${status}, the call waits`);
			for (const [run, waiting, why] of [
				[{ status: "completed" }, false, "completed, no call waits (a restart left the card)"],
				[{ status: "running" }, false, "running, no call waits"],
				[{ status: "interrupted" }, true, "stopped while the call still waits"],
				[{ status: "failed" }, true, "failed"],
				[{ status: "cancelled" }, true, "cancelled"],
				[{ status: "rolled_back" }, true, "rolled back"],
				[undefined, true, "no run"],
			] as const) {
				const refused = answer(run, waiting);
				assert.deepEqual(refused.failed, { reason: "agent_stopped" }, why);
				assert.deepEqual(refused.dispatched, [], why);
			}
			assert.equal(runtimeWaits(), serverHelpers.piHarnessSecretRequestWaits(), "both chunks share one registry");
		});
	});

	test("patches t3's installed server bundle into valid JavaScript", { skip: !existsSync(original) && "t3 not installed" }, () => {
		const { texts, fileOf, patched, applied } = patchInstalled();
		assert.deepEqual(applied, ALL);
		// Four chunks: contracts, the MCP service with the Pi adapter and the Antigravity flavor, the runtime layer (orchestrator and ACP adapter), and the workflow store.
		assert.equal(patched.size, 4);
		const text = patched.get(fileOf(PATCHES[0]!))!;
		const server = patched.get(fileOf(PATCHES.find((patch) => patch.name === "delegate-fork-tool")!))!;

		// The patched questions card and its response, run as bundled (with the bundle's own helpers).
		const between = (body: string, start: string, end: string) => body.slice(body.indexOf(start), body.indexOf(end, body.indexOf(start)));
		const source = (start: string, end: string) => between(text, start, end);
		const helpers = source("function piRecordField(", "function piRecordNumber(");
		// The helpers call Effect's predicates under the bundler's (build-specific) names.
		const isObject = /return ([\w$]+)\(input\)/.exec(helpers)![1]!;
		const isString = /return ([\w$]+)\(value\)/.exec(helpers)![1]!;
		const { piQuestions, piUiResponse } = new Function(
			isObject,
			isString,
			`${helpers}\n${source("function piQuestions(", "const PiAdapterV2Driver")}\nreturn { piQuestions, piUiResponse };`,
		)((v: unknown) => typeof v === "object" && v !== null, (v: unknown) => typeof v === "string");
		const questions = piQuestions("r1", {
			questions: [{ title: "Area?", options: [{ label: "A", description: " pick A " }, { label: "" }, "not an option", { description: "no label" }] }, { title: " " }],
		});
		assert.deepEqual(questions, [
			{ id: "r1-0", header: "Question", question: "Area?", options: [{ label: "A", description: "pick A", value: "A" }, { label: "Empty value", description: "Empty value", value: "" }] },
			{ id: "r1-1", header: "Question", question: "Question", options: [] },
		]);
		const pending = { method: "questions", turnItem: { type: "user_input_request", questions } };
		assert.deepEqual(piUiResponse(pending, undefined, { "r1-1": "typed", "r1-0": ["A"] }), { values: [null, "typed"] });
		assert.deepEqual(piUiResponse(pending, undefined, undefined), { cancelled: true });
		assert.deepEqual(piUiResponse({ method: "select", questionId: "q" }, undefined, { q: "A" }), { value: "A" });

		// Each Pi background item as a pending task, run as bundled (with the bundle's record helpers).
		const recordHelpers = source("function piRecordField(", "function findReportedPiModel(");
		const isNumber = /return ([\w$]+)\(value\) && Number\.isFinite/.exec(recordHelpers)![1]!;
		const { piBackgroundTasks, piSameFlatRecords } = new Function(
			isObject,
			isString,
			isNumber,
			`${recordHelpers}\n${source("const piBackgroundClock", "const STREAM_FLUSH_MS")}\nreturn { piBackgroundTasks, piSameFlatRecords };`,
		)((v: unknown) => typeof v === "object" && v !== null, (v: unknown) => typeof v === "string", (v: unknown) => typeof v === "number");
		const startedAt = Date.UTC(2026, 10, 14, 13, 2, 11);
		const clock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).format(startedAt);
		const tasks = piBackgroundTasks(
			[
				{ id: "toolu_1", kind: "call", label: "bash: pytest -x", command: "pytest -x", startedAt, processGroup: 42, logPath: "/tmp/j/toolu_1.log", toolCallId: "toolu_1" },
				{ id: "process-7", kind: "process", label: "process: npm run dev", command: "npm run dev", startedAt, pid: 7, processGroup: 5, toolCallId: "toolu_2" },
				{ id: "toolu_3", kind: "call", label: "workflow: inline run r1", startedAt, logPath: "/tmp/j/toolu_3.log", url: "http://127.0.0.1:4317/workflows/r1", toolCallId: "toolu_3" },
				{ id: "toolu_4", kind: "call", label: "bash: cargo miri test", command: "cargo miri test", startedAt, toolCallId: "toolu_4", awaited: false },
				{ id: "", label: "no id" },
				null,
			],
			(toolCallId: string) => `item:${toolCallId}`,
		);
		assert.deepEqual(tasks, [
			{ taskId: "toolu_1", kind: "command", description: `bash: pytest -x · started ${clock} · process group 42 · log /tmp/j/toolu_1.log`, command: "pytest -x", itemId: "item:toolu_1", awaited: true },
			{ taskId: "process-7", kind: "command", description: `process: npm run dev · started ${clock} · pid 7 (group 5)`, command: "npm run dev", itemId: "item:toolu_2", awaited: true },
			{ taskId: "toolu_3", kind: "background_task", description: `workflow: inline run r1 · started ${clock} · log /tmp/j/toolu_3.log · http://127.0.0.1:4317/workflows/r1`, itemId: "item:toolu_3", awaited: true },
			{ taskId: "toolu_4", kind: "command", description: `bash: cargo miri test · started ${clock}`, command: "cargo miri test", itemId: "item:toolu_4", awaited: false },
		]);
		assert.deepEqual(piBackgroundTasks(undefined, String), []);
		assert.equal(piSameFlatRecords(tasks, tasks.map((task: object) => ({ ...task }))), true);
		assert.equal(piSameFlatRecords(tasks, tasks.slice(1)), false);
		assert.equal(piSameFlatRecords(tasks, tasks.map((task: { awaited: boolean }) => ({ ...task, awaited: true }))), false, "a release is a change");
		assert.equal(piSameFlatRecords([{ a: 1 }], [{ a: 1, b: 2 }]), false);

		// The forked task's first message, as the patched MCP service writes it.
		const taskPrompt = new Function(`${between(server, "function taskPrompt(", "// src/mcp/")}\nreturn taskPrompt;`)();
		const link = "[Research](t3-thread://v2/env/thread%3Aparent)";
		assert.equal(taskPrompt({ task: "Spike A" }, link), `Forked from ${link}.\n\nSpike A`);
		assert.equal(taskPrompt({ task: "Spike A", role: "research" }, link), `Forked from ${link}.\n\nAct as the research sub-agent for this task.\n\nSpike A`);
		assert.equal(taskPrompt({ task: "Spike A", role: "general" }), "Spike A", "a task without fork is unchanged");

		// The template check, run as bundled with the chunk's own node imports (which the patch requires).
		assert.ok(server.includes('import * as NodeFS from "node:fs";\nimport * as NodePath from "node:path";\n'));
		assert.ok(server.includes('import * as NodeOS from "node:os";\n'));
		const { piTemplatesDir, resolveTemplateSessionFile } = new Function("NodeFS", "NodePath", "NodeOS", "process", `${between(server, "function piTemplatesDir(", "function taskPrompt(")}\nreturn { piTemplatesDir, resolveTemplateSessionFile };`)(
			{ realpathSync, statSync },
			{ join, isAbsolute, sep },
			{ homedir },
			{ env: {} },
		);
		assert.equal(piTemplatesDir({}), join(homedir(), ".pi", "agent", "templates"));
		assert.equal(piTemplatesDir({ PI_CODING_AGENT_DIR: "~/agent" }), join(homedir(), "agent", "templates"));
		const agent = realpathSync(mkdtempSync(join(tmpdir(), "t3-templates-")));
		try {
			mkdirSync(join(agent, "templates", "review", "repo"), { recursive: true });
			const session = join(agent, "templates", "review", "repo", "session.jsonl");
			writeFileSync(session, "{}\n");
			writeFileSync(join(agent, "elsewhere.jsonl"), "{}\n");
			symlinkSync(join(agent, "elsewhere.jsonl"), join(agent, "templates", "escape.jsonl"));
			const templates = join(agent, "templates");
			assert.deepEqual(resolveTemplateSessionFile(join(templates, "review", "..", "review", "repo", "session.jsonl"), templates), { file: session });
			for (const outside of [join(agent, "elsewhere.jsonl"), join(templates, "escape.jsonl"), "review/repo/session.jsonl", join(templates, "review")]) {
				assert.match(resolveTemplateSessionFile(outside, templates).problem, /must be a Pi session template file under/, outside);
			}
			assert.match(resolveTemplateSessionFile(join(templates, "gone.jsonl"), templates).problem, /does not exist/);
		} finally {
			rmSync(agent, { recursive: true, force: true });
		}

		// The forked child's Pi process, as the patched adapter launches it: its launch-argument code run
		// as bundled, composed as `PiAdapter.forkThread` (through forkSessionIntoCwd) composes it.
		const forkSession = source("const forkSessionIntoCwd = ", "forkScoped);");
		assert.match(forkSession, /args: \[\n\t+\.\.\.forkLaunch\.args,\n\t+"--fork",\n\t+sourceFile\n\t+\],\n\t+cwd,/, "the fork runs `pi … --fork <source session file>` in the child's checkout");
		const forkThread = source("forkThread: fn(\"PiAdapter.forkThread\")", "new ProviderAdapterForkThreadError(");
		assert.match(forkThread, /const boundary = target === void 0 \? \{ type: "nothing" \}/, "without a turn the whole branch is copied");
		assert.match(forkThread, /forkSessionIntoCwd\(targetFile \?\? boundaryFile \?\? currentFile, boundary,/, "from the source's current session file");
		// Pi's launch code lives in its own chunk, with the questions-capability patch.
		const launchText = patched.get(fileOf(PATCHES.find((patch) => patch.name === "questions-capability")!))!;
		const launchModule = between(launchText, "const RESERVED_PI_LAUNCH_ARGUMENTS", "const materializePiT3McpExtension") + between(launchText, "function buildPiRpcLaunch(", "// ../../packages/provider-pi/src/server/usage.ts");
		const { resolvePiLaunchArgs, buildPiRpcLaunch } = new Function(
			"tokenizeCliArgs",
			"T3_MCP_URL_ENV",
			"T3_MCP_BEARER_ENV",
			"T3_PI_RUNTIME_MODE_ENV",
			"T3_PI_MCP_EXTENSION_PATH_ENV",
			`${launchModule}\nreturn { resolvePiLaunchArgs, buildPiRpcLaunch };`,
		)((args: string) => args.split(/\s+/).filter(Boolean), "T3_MCP_URL", "T3_MCP_BEARER_TOKEN", "T3_PI_RUNTIME_MODE", "T3_PI_MCP_EXTENSION_PATH");
		// `--fork` is t3's own: a user's launch arguments cannot set it.
		assert.deepEqual(resolvePiLaunchArgs("--fork /tmp/other.jsonl"), { ok: false, message: "Pi launch argument '--fork' is controlled by T3 Code and cannot be overridden." });
		const launchArgs = resolvePiLaunchArgs("--model anthropic/claude-opus --thinking high --extension /harness/ext.ts --tools read,bash");
		assert.ok(launchArgs.ok);
		const forkLaunch = buildPiRpcLaunch({
			launchArgs: launchArgs.args,
			environment: { HOME: "/home/u", T3_MCP_URL: "http://stale" },
			mcpSession: undefined,
			extensionPath: undefined,
			shortLived: true,
			disableExtensions: true,
			disableTools: true,
		});
		const sessionFile = "/home/u/.pi/agent/sessions/--parent--/2026-11-14T10-00-00-000Z_abc.jsonl";
		const args = [...forkLaunch.args, "--fork", sessionFile];
		assert.deepEqual(args, ["--mode", "rpc", "--model", "anthropic/claude-opus", "--thinking", "high", "--offline", "--no-extensions", "--no-tools", "--fork", sessionFile]);
		assert.deepEqual(forkLaunch.env, { HOME: "/home/u", PI_RPC_DIALOGS: "questions" });

		// The handoff and connection checks, run as bundled.
		const fnSource = (name: string, body = text) => {
			const start = body.indexOf(`function ${name}(`);
			return body.slice(start, body.indexOf("\n}\n", start) + 2);
		};
		const piHandoffEndsTurn = new Function(`${fnSource("piHandoffEndsTurn")}\nreturn piHandoffEndsTurn;`)();
		const handoff = { toolName: "mcp__t3-code__t3_worktree_handoff", toolCallId: "call_1" };
		assert.equal(piHandoffEndsTurn(handoff), true);
		assert.equal(piHandoffEndsTurn({ ...handoff, toolName: "t3_worktree_handoff" }), true);
		assert.equal(piHandoffEndsTurn({ ...handoff, isError: true }), false, "a refused handoff leaves the thread where it is");
		assert.equal(piHandoffEndsTurn({ ...handoff, parentToolCallId: "call_0" }), false, "a script's call (a workflow) is not the turn's last step");
		for (const toolName of ["mcp__t3-code__t3_worktree_status", "mcp__t3-code__t3_worktree_handoff_v2", "bash", undefined]) {
			assert.equal(piHandoffEndsTurn({ ...handoff, toolName }), false, String(toolName));
		}
		// Tool call events outside their turn, run as bundled: each goes to the turn its call started in.
		const piToolCallTurn = new Function(`${fnSource("piToolCallTurn")}\nreturn piToolCallTurn;`)();
		const runningCalls = new Map<string, unknown>();
		const [first, second] = [{ turn: 1 }, { turn: 2 }];
		const toolEvent = (phase: "start" | "update" | "end", toolCallId: string) => ({
			type: `tool_execution_${phase}`,
			toolCallId,
			...(toolCallId.includes("/") ? { parentToolCallId: toolCallId.split("/")[0] } : {}),
		});
		const ownerOf = (turn: unknown, lastTurn: unknown, phase: "start" | "update" | "end", toolCallId: string) => piToolCallTurn(runningCalls, turn, lastTurn, toolEvent(phase, toolCallId));
		// Turn 1: a workflow starts its page render and a 45-second wait, then moves to the background.
		assert.equal(ownerOf(first, first, "start", "w"), first);
		assert.equal(ownerOf(first, first, "start", "w/1"), first);
		assert.equal(ownerOf(first, first, "start", "w/2"), first);
		assert.equal(ownerOf(first, first, "end", "w"), first);
		// Turn 1 ended: the render ends, the wait times out, the next wait slice starts.
		assert.equal(ownerOf(null, first, "end", "w/1"), first, "a call that ends after its turn ends in it");
		assert.equal(ownerOf(null, first, "update", "w/2"), first);
		assert.equal(ownerOf(null, first, "end", "w/2"), first);
		assert.equal(ownerOf(null, first, "start", "w/3"), first, "a call that starts between turns goes to the last turn");
		// Turn 2 (the wake): the slice from between turns ends in turn 1, the end page renders in turn 2.
		assert.equal(ownerOf(second, second, "start", "w/4"), second);
		assert.equal(ownerOf(second, second, "update", "w/3"), first);
		assert.equal(ownerOf(second, second, "end", "w/3"), first, "a call keeps the turn it started in");
		// Turn 2 ended before the render did.
		assert.equal(ownerOf(null, second, "end", "w/4"), second);
		assert.equal(runningCalls.size, 0, "an ended call is forgotten");
		// No turn ever ran: nowhere to show it, and nothing kept. An event without an id keeps the active turn.
		assert.equal(ownerOf(null, undefined, "start", "x"), null);
		assert.equal(runningCalls.size, 0);
		assert.equal(piToolCallTurn(runningCalls, second, second, { type: "tool_execution_start" }), second);
		// The adapter sends every phase through it, and drops none for lack of an active turn.
		for (const phase of ["start", "update", "end"]) assert.ok(text.includes(`yield* emitOwnedToolItem(state, turn, event, "${phase}");`), phase);
		assert.ok(!/if \(turn !== null\)(?: \{\s*turn\.sawAgentActivity = true;)?\s*yield\* emitToolItem\(/.test(text));
		// A call that moved to the background keeps its turn until its real end, run as bundled.
		const bg = (type: string, toolCallId: string, fields: object = {}) => ({ type, toolCallId, ...fields });
		assert.equal(piToolCallTurn(runningCalls, first, first, bg("tool_execution_start", "wf")), first);
		assert.equal(piToolCallTurn(runningCalls, first, first, bg("tool_execution_end", "wf", { background: true })), first);
		assert.equal(runningCalls.get("wf"), first, "a call in the background stays its turn's");
		assert.equal(piToolCallTurn(runningCalls, null, first, bg("tool_execution_end", "wf", { background: true })), first, "a repeated background end changes nothing");
		assert.equal(piToolCallTurn(runningCalls, second, second, bg("tool_execution_background_end", "wf", { isError: true })), first, "its real end, during a later turn, goes to the turn it started in");
		assert.equal(runningCalls.size, 0, "and is forgotten then");
		assert.equal(piToolCallTurn(runningCalls, null, second, bg("tool_execution_background_end", "gone")), second, "an end of an unknown call goes to the last turn");
		assert.equal(runningCalls.size, 0);
		const piToolItemStatus = new Function(`${fnSource("piToolItemStatus")}\nreturn piToolItemStatus;`)();
		const end = (fields: object) => ({ type: "tool_execution_end", toolCallId: "c", ...fields });
		const backgroundEnd = (fields: object) => ({ type: "tool_execution_background_end", toolCallId: "c", ...fields });
		for (const [event, phase, interrupted, expected] of [
			[{ type: "tool_execution_start" }, "start", false, "running"],
			[{ type: "tool_execution_update" }, "update", false, "running"],
			[end({}), "end", false, "completed"],
			[end({ isError: true }), "end", false, "failed"],
			[end({ isError: true }), "end", true, "interrupted"],
			[end({ background: true }), "end", false, "running"],
			[end({ background: true, isError: true }), "end", true, "running"],
			[backgroundEnd({ isError: false }), "end", false, "completed"],
			[backgroundEnd({ isError: true }), "end", false, "failed"],
			[backgroundEnd({ isError: true }), "end", true, "failed"],
			[backgroundEnd({ isError: true, stopped: true }), "end", false, "interrupted"],
			[backgroundEnd({ isError: false, stopped: true }), "end", false, "interrupted"],
		] as const) {
			assert.equal(piToolItemStatus(event, phase, interrupted), expected, `${JSON.stringify(event)} ${phase} ${interrupted}`);
		}
		// The adapter: the real end goes through the same routing as every phase, the item takes the status and the end's result, and an end between turns comes again at the next turn.
		assert.ok(text.includes('case "tool_execution_background_end":\n\t\t\t\t\t\tyield* emitOwnedToolItem(state, turn, event, "end");\n\t\t\t\t\t\treturn;'));
		assert.ok(text.includes('const status = piToolItemStatus(event, phase, turn.interrupted);\n\t\t\t\tconst completed = status !== "running";'));
		assert.ok(text.includes('const resultRecord = phase === "end" ? event["result"] : event["partialResult"];'), "a background end shows the moved result while it runs");
		assert.ok(text.includes('if (turn === null && phase === "end") piLateToolEnds.push([owner, event]);'));
		assert.ok(text.includes("const turn = state?.activeTurn ?? null;\n\t\t\t\tif (turn !== null) yield* emitLateToolEnds();\n\t\t\t\tswitch"));
		const piConnectionFailure = new Function(`${fnSource("piConnectionFailure")}\nreturn piConnectionFailure;`)();
		// The final errors of Pi turns that failed in November 2026, as t3 stored them.
		for (const lost of [
			"Request timed out.",
			"Connection error.: write EPIPE",
			"terminated: other side closed (UND_ERR_SOCKET)",
			"terminated: read ETIMEDOUT",
			"fetch failed",
			"getaddrinfo ENOTFOUND api.anthropic.com",
			"socket hang up",
			'502 {"type":"https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-5xx-errors/error-502/","title":"Error 502: Bad gateway"}',
			"API Error: 524 A timeout occurred",
		]) {
			assert.equal(piConnectionFailure(lost), true, lost);
		}
		for (const real of [
			'400 {"type":"error","error":{"type":"invalid_request_error","message":"A maximum of 4 blocks with cache_control may be provided. Found 27."}}',
			"Claude API rate limit reached. Try again later.",
			'429 {"type":"error","error":{"type":"rate_limit_error","message":"all adapters are in cooldown; retry in 33s"}}',
			'503 {"type":"error","error":{"type":"api_error","message":"all adapters failed: credential validation failed"}}',
			"You’ve hit your usage limit. Upgrade to Pro",
			"401 authentication failed after timeout",
			"the prompt exceeds the model's context window (timed out compacting)",
			"Pi reported a model error.",
			"request req_5021abc failed validation",
			"tool output took 504ms and was rejected",
		]) {
			assert.equal(piConnectionFailure(real), false, real);
		}

		// Pi's turn end, run as bundled with recording stand-ins for its collaborators.
		const finalizeSource = source("const finalizeTurn = fnUntraced(function* (state, readUsage = true)", "const scheduleSettleProbe").replace("const finalizeTurn = ", "").trimEnd().replace(/;$/, "");
		const done = (value?: unknown) => ({ *[Symbol.iterator]() { return value; } });
		type Recorded = { events: Record<string, any>[]; retries: { status: string; failure: unknown }[]; sessions: unknown[][] };
		const endTurn = (fields: Record<string, unknown>): Recorded => {
			const seen: Recorded = { events: [], retries: [], sessions: [] };
			const step = (record: (...args: any[]) => void) => (...args: any[]) => (record(...args), done());
			const finalizeTurn = new Function("deps", `with (deps) { return ${finalizeSource}; }`)({
				fnUntraced: (body: unknown) => body,
				now: done("now"),
				PI_PROVIDER: "pi",
				closed: false,
				piAsyncRuns: new Map(),
				piConnectionFailure,
				completeOpenStreamItems: step(() => {}),
				emitCompaction: step(() => {}),
				cancelPendingPrompts: step(() => {}),
				emitSteerStatus: step(() => {}),
				emitProviderRetry: step((_turn, retry, status) => seen.retries.push({ status, failure: retry.failure })),
				captureTurnTreeRefs: () => done(null),
				readTokenUsage: () => done(undefined),
				emit: step((event) => seen.events.push(event)),
				updateProviderThread: step(() => {}),
				providerRef: String,
				updateProviderSession: step((...args) => seen.sessions.push(args)),
				baseItemFields: (_turn: unknown, id: string) => ({ id }),
				itemOrdinal: () => 7,
			});
			const turn = { interrupted: false, nativeAborted: false, activeCompaction: null, activeProviderRetry: null, unreadSteers: [], rejectedPromptFailure: null, failure: null, providerTurn: { id: "turn-1" }, turnInput: { threadId: "thread-1", runOrdinal: 3 }, ...fields };
			const state = { activeTurn: turn, providerThread: { id: "provider-thread-1" } };
			assert.equal(finalizeTurn(state, false).next().done, true);
			assert.equal(state.activeTurn, null);
			return seen;
		};
		const ofType = (seen: Recorded, type: string) => seen.events.filter((event) => event.type === type);
		const outcome = (seen: Recorded) => ({ turn: ofType(seen, "provider_turn.updated")[0]!.providerTurn.status, terminal: ofType(seen, "turn.terminal")[0] });
		const timedOut = { class: "provider_error", message: "Request timed out.", code: null, retryable: false };

		const lost = endTurn({ failure: timedOut });
		assert.equal(outcome(lost).turn, "interrupted");
		assert.deepEqual(outcome(lost).terminal, {
			type: "turn.terminal",
			driver: "pi",
			providerThreadId: "provider-thread-1",
			providerTurnId: "turn-1",
			runOrdinal: 3,
			status: "interrupted",
			failure: null,
			reason: "The connection to the model provider failed (Request timed out.). The conversation is intact: send a message to continue.",
			threadDisposition: "reusable",
		});
		assert.deepEqual(
			ofType(lost, "turn_item.updated").map((event) => event.turnItem),
			[{ id: "terminal-failure:turn-1", status: "failed", title: null, completedAt: "now", type: "error", failure: { ...timedOut, class: "transport_error", retryable: true } }],
			"the cause stays visible, as a retryable transport error",
		);
		assert.deepEqual(lost.sessions, [["ready", null]], "the session is not in error");

		const afterRetries = endTurn({ failure: { ...timedOut, message: "terminated: other side closed (UND_ERR_SOCKET)" }, activeProviderRetry: { retry: { attempt: 3, maxAttempts: 3, retryDelayMs: 8000 }, startedAt: "then" } });
		assert.equal(outcome(afterRetries).terminal.status, "interrupted");
		assert.equal(outcome(afterRetries).terminal.retry, undefined);
		assert.deepEqual(afterRetries.retries, [{ status: "failed", failure: { ...timedOut, message: "terminated: other side closed (UND_ERR_SOCKET)", class: "transport_error", retryable: true } }], "Pi's exhausted retries show on their card");
		assert.deepEqual(ofType(afterRetries, "turn_item.updated"), []);

		const invalid = { class: "provider_error", message: '400 {"type":"error","error":{"type":"invalid_request_error"}}', code: null, retryable: false };
		const real = endTurn({ failure: invalid });
		assert.equal(outcome(real).turn, "failed");
		assert.deepEqual(
			{ ...outcome(real).terminal, providerThreadId: undefined },
			{ type: "turn.terminal", driver: "pi", providerThreadId: undefined, providerTurnId: "turn-1", runOrdinal: 3, failureItemOrdinal: 7, status: "failed", failure: invalid, threadDisposition: "reusable" },
		);
		assert.deepEqual(ofType(real, "turn_item.updated")[0]!.turnItem.failure, invalid);
		assert.deepEqual(real.sessions, [["error", invalid.message]]);
		const rejected = endTurn({ rejectedPromptFailure: { ...timedOut, message: "Prompt timed out waiting for the previous turn." } });
		assert.equal(outcome(rejected).terminal.status, "failed", "t3's own refusal of a prompt is not a lost connection");

		assert.deepEqual(outcome(endTurn({ nativeAborted: true, endedByHandoff: true })), outcome(endTurn({})), "the abort after a handoff ends the turn as completed");
		assert.equal(outcome(endTurn({})).terminal.status, "completed");
		const stopped = endTurn({ interrupted: true, failure: timedOut });
		assert.equal(outcome(stopped).terminal.status, "interrupted");
		assert.equal(outcome(stopped).terminal.reason, undefined, "a Stop names no connection failure");
		assert.deepEqual(ofType(stopped, "turn_item.updated"), []);

		// The handoff's turn start (in the orchestrator's chunk): the stale session goes before the thread's session opens.
		const orchestrator = patched.get(fileOf(PATCHES.find((patch) => patch.name === "handoff-waits-for-run")!))!;
		const turnStart = between(orchestrator, "const resolvedRuntimePolicy = resolvedPolicy.success;", "const sessionResult = ");
		assert.ok(turnStart.includes("/* workspaceMovedSessionRestarts */"), "the restart precedes providerSessions.open");
		assert.match(orchestrator, /const workspaceMoveWaitsForRun = [^\n]+\n\t\tconst detachSessionIds = new Set\([^\n]*thread\.worktreePath \? \(providerContext\?\.providerSessions \?\? \[\]\)\.filter\(\(session\) => !workspaceMoveWaitsForRun/);

		// t3_thread_search's identity matches: its query run as bundled on SQLite with t3's tables.
		const identity = new Function("findAll", "Struct", "NullOr", "TitleCandidateRow", "ThreadId", "ProjectId", "sql", `${between(server, "\tconst threadIdentityQuery = ", "\tconst titleCandidates = findAll({")}\nreturn { threadIdentityQuery, threadIdentityMatches };`)(
			(spec: { execute: (request: unknown) => unknown }) => (request: unknown) => spec.execute(request),
			(fields: unknown) => fields,
			(schema: unknown) => schema,
			{ fields: { projectTitle: "String" } },
			"ThreadId",
			"ProjectId",
			(strings: TemplateStringsArray, ...values: unknown[]) => ({ text: strings.join("?"), values }),
		);
		const db = new DatabaseSync(":memory:");
		db.exec(`
			CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT, deleted_at TEXT, payload_json TEXT NOT NULL);
			CREATE TABLE orchestration_v2_projection_subagents (subagent_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, child_thread_id TEXT, origin TEXT NOT NULL, status TEXT NOT NULL, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL);
		`);
		const child = (uuid: string) => `thread:delegated-task:command%3Amcp%3A6cfe3118-00b2-411e-82e1-18f74c3f6773%3Adelegate-task%3A${uuid}`;
		const coordinator = "thread:project:p1:aaaa1111-0000-4000-8000-000000000001";
		const handoffChild = child("ffba61bd-d2aa-45f5-a9b8-eff026715971");
		const lensChild = child("7dedfc9f-eee1-4c73-bc29-1b85931bb2e8");
		const rows: [id: string, project: string, title: string, updated: string, subagent: boolean, archived?: boolean, deleted?: boolean][] = [
			[coordinator, "p1", "Dream run", "2026-11-14T09:00:00Z", false],
			[handoffChild, "p1", "t3 patches: worktree handoff mid-turn", "2026-11-14T10:00:00Z", true],
			[lensChild, "p1", "pi-lens: knip purge", "2026-11-14T11:00:00Z", true],
			[child("0ld0ld00-0000-4000-8000-000000000003"), "p1", "worktree handoff (old try)", "2026-11-13T10:00:00Z", true, true],
			[child("e15e0000-0000-4000-8000-000000000004"), "p2", "worktree handoff elsewhere", "2026-11-14T12:00:00Z", true],
			[child("deadbeef-0000-4000-8000-000000000005"), "p1", "deleted child", "2026-11-14T13:00:00Z", true, false, true],
			["thread:project:p1:bbbb2222-0000-4000-8000-000000000006", "p1", "worktree handoff design", "2026-11-14T14:00:00Z", false],
			[child("9a9a9a9a-0000-4000-8000-000000000007"), "p1", "notes on ffba61bd", "2026-11-14T15:00:00Z", true],
		];
		const insertThread = db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
		for (const [id, project, title, updated, subagent, archived, deleted] of rows) {
			const lineage = subagent ? { relationshipToParent: "subagent", parentThreadId: coordinator } : { relationshipToParent: null, parentThreadId: null };
			insertThread.run(id, project, title, updated, updated, archived ? updated : null, deleted ? updated : null, JSON.stringify({ id, title, lineage }));
		}
		const insertTask = db.prepare("INSERT INTO orchestration_v2_projection_subagents VALUES (?, ?, ?, 'app_owned', 'running', '2026-11-14T10:00:00Z', '{}')");
		insertTask.run("node:delegated-task:2f81460e-866e-45bc-82e0-f090d023f14f", coordinator, lensChild);
		insertTask.run("node:delegated-task:command%3Amcp%3A6cfe3118%3Adelegate-task%3Affba61bd-d2aa-45f5-a9b8-eff026715971", coordinator, handoffChild);
		insertTask.run("node:native:pending-0000-4000-8000-000000000009", coordinator, null);
		const find = (query: string, projectId: string | null = null) => {
			const { text: statement, values } = identity.threadIdentityMatches(identity.threadIdentityQuery(query, projectId));
			return db.prepare(statement).all(...values).map((row: Record<string, unknown>) => [row.threadId, row.source]);
		};
		assert.deepEqual(find("ffba61bd"), [[handoffChild, "id"], [child("9a9a9a9a-0000-4000-8000-000000000007"), "title"]], "8 characters of a child's id, then a newer child naming them in its title");
		assert.deepEqual(find(" FFBA61BD-D2AA "), [[handoffChild, "id"]], "in any case, trimmed");
		assert.deepEqual(find("2f81460e"), [[lensChild, "id"]], "part of a task id that differs from its child's");
		assert.deepEqual(find("node:delegated-task:2f81460e-866e-45bc-82e0-f090d023f14f"), [[lensChild, "id"]], "a whole taskId");
		assert.deepEqual(find(`[pi-lens](t3-thread://v2/env-1/${lensChild})`), [[lensChild, "id"]], "a thread link");
		assert.deepEqual(find(`t3-thread://v1/${handoffChild}`), [[handoffChild, "id"]], "a v1 thread link");
		assert.deepEqual(find("thread:delegated-task:command:mcp:6cfe3118-00b2"), [[child("9a9a9a9a-0000-4000-8000-000000000007"), "id"], [child("e15e0000-0000-4000-8000-000000000004"), "id"], [lensChild, "id"], [handoffChild, "id"], [child("0ld0ld00-0000-4000-8000-000000000003"), "id"]], "a decoded id, newest first, archived included, deleted not");
		assert.deepEqual(find("worktree handoff", "p1"), [[handoffChild, "title"]], "a delegated child's title in the project; not an archived child, not a top-level thread (the title search ranks those)");
		assert.deepEqual(find("Worktree Handoff"), [[child("e15e0000-0000-4000-8000-000000000004"), "title"], [handoffChild, "title"]], "without a project, every project's children");
		assert.deepEqual(find("ffba61bd", "p1"), [[handoffChild, "id"], [child("9a9a9a9a-0000-4000-8000-000000000007"), "title"]], "an id match ranks above a newer title match");
		assert.deepEqual(find("deadbeef"), [], "a deleted thread is gone, even by id");
		assert.deepEqual(find("handoff").map(([, source]) => source), ["title", "title"], "a word without a digit is not taken for an id");
		assert.deepEqual(find("delegate-task"), [], "nor a fragment every delegated id shares");
		assert.deepEqual(identity.threadIdentityQuery("ab", null), { needle: "", title: "", projectId: null }, "too short for either");
		assert.equal(identity.threadIdentityQuery("ffba 61bd", "p1").needle, "", "words are not an id");
		assert.equal(identity.threadIdentityQuery("thread%253Aproject%3Ap1", null).needle, "thread:project:p1", "encoded ids are compared decoded");
		// The tool lists them: ids first, then the title search, then delegated titles, then messages.
		assert.ok(server.includes('...identityHits.filter((hit) => hit.source === "id"),\n\t\t\t...titleHits.filter((hit) => !identified.has(hit.threadId)).slice(0, limit - messageSlots),\n\t\t\t...identityHits.filter((hit) => hit.source !== "id"),\n\t\t\t...messageHits'));

		// A parent's follow-up to its delegated child, run as bundled (recordSubagentFollowup) with stand-ins
		// for the projection store. The incident (2026-11-16): the parent's stop disposed the delivery of a
		// task whose child had failed without a result; the parent's later follow-ups stayed that task's.
		const effect = (value?: unknown) => ({
			*[Symbol.iterator]() {
				return value;
			},
			pipe() {
				return this;
			},
		});
		const followupText = patched.get(fileOf(PATCHES.find((patch) => patch.name === "followup-after-disposed-delivery")!))!;
		const followupStart = followupText.indexOf("const recordSubagentFollowup = ");
		const followupSource = followupText.slice(followupStart, followupText.indexOf("\n\t});\n", followupStart) + 4).replace("const recordSubagentFollowup = ", "");
		assert.ok(followupSource.includes('original.result === null && original.completionDelivery?.state !== "disposed"'));
		const pendingEvents = /yield\* ([\w$]+)\(events\);/.exec(followupSource)![1]!;
		const mayStartSource = fnSource("mayStartSubagentFollowup", followupText);
		const isCompactionMessage = /if \(([\w$]+)\(\{\s*role: "user"/.exec(mayStartSource)![1]!;
		const ownerSource = fnSource("followUpOwnerRun", followupText);
		const isActiveRun = /\.filter\(([\w$]+)\)\.toSorted/.exec(ownerSource)![1]!;
		const mayStartSubagentFollowup = new Function(isCompactionMessage, `${mayStartSource}\nreturn mayStartSubagentFollowup;`)(() => false);
		const parentId = "thread:parent";
		const childId = "thread:child";
		const originalId = "node:delegated-task:original";
		const childRun = { id: "run:child:5", status: "starting", providerInstanceId: "pi", providerThreadId: "provider-thread:child", modelSelection: { instanceId: "pi", model: "opus" } };
		const parentRuns = [
			{ id: "run:parent:9", status: "completed", ordinal: 9, rootNodeId: "node:9", providerThreadId: "provider-thread:parent" },
			{ id: "run:parent:14", status: "running", ordinal: 14, rootNodeId: "node:14", providerThreadId: "provider-thread:parent" },
		];
		const followUp = (original: Record<string, unknown>, command: Record<string, unknown> = {}) => {
			const emitted: Record<string, any>[] = [];
			const deps: Record<string, unknown> = {
				fnUntraced: (body: unknown) => body,
				mayStartSubagentFollowup,
				[pendingEvents]: () =>
					effect([
						{ type: "message.updated", payload: { id: "message:1", runId: childRun.id, createdAt: "2026-11-16T11:40:40.000Z" } },
						{ type: "run.created", payload: childRun },
					]),
				projectionStore: {
					getRunProviderRecords: () => effect({ providerTurns: [], attempts: [] }),
					getThread: () => effect({ id: childId, title: "Werkzeuge", lineage: { relationshipToParent: "subagent", parentThreadId: parentId }, forkedFrom: { type: "node", nodeId: originalId } }),
					getThreadRecords: (threadId: string) => {
						// followup-held-for-child-work reads the child's settled work; the new run comes from the pending events.
						if (threadId === childId) return effect({ runs: [], messages: [], subagents: [], providerThreads: [] });
						assert.equal(threadId, parentId);
						return effect({ runs: parentRuns, subagents: [{ id: originalId, origin: "app_owned", childThreadId: childId, threadId: parentId, runId: "run:parent:9", ...original }], providerTurns: [], attempts: [] });
					},
				},
				delegatedTaskProgress: () => ({ state: "working", resultRun: undefined }),
				followupHeldForChildWork: () => false,
				mapDispatchError: () => (value: unknown) => value,
				followUpOwnerRun: new Function(isActiveRun, "latestExecutedRun", `${ownerSource}\nreturn followUpOwnerRun;`)(
					(run: { status: string }) => ["preparing", "starting", "running"].includes(run.status),
					(runs: unknown[]) => runs.at(-1),
				),
				providerAdapters: { get: () => effect({ driver: "pi" }) },
				idAllocator: { derive: { delegatedTaskNode: ({ commandId }: { commandId: string }) => `node:delegated-task:${commandId}`, delegatedTaskTurnItem: ({ commandId }: { commandId: string }) => `turn-item:${commandId}` } },
				providerTurnForRun: () => undefined,
				nextTurnItemOrdinal: () => effect(1400),
				emit: () => (event: Record<string, unknown>) => (emitted.push(event), effect()),
			};
			const record = new Function("deps", `with (deps) { return ${followupSource}; }`)(deps);
			const send = { type: "message.dispatch", commandId: "command:mcp:s1:thread-send:x", threadId: childId, messageId: "message:1", text: "Rebase onto main.", createdBy: "agent", creationSource: "mcp", senderThreadId: parentId, ...command };
			assert.equal(record(send, []).next().done, true);
			return emitted;
		};
		const disposed = { status: "running", result: null, completionWake: "always", completionDelivery: { state: "disposed", observedByRunId: null } };
		const created = followUp(disposed);
		assert.deepEqual(created.map((event) => event.type), ["run.updated", "node.updated", "subagent.updated", "turn-item.updated"]);
		const newTaskId = "node:delegated-task:command:mcp:s1:thread-send:x";
		assert.equal(created[0]!.payload.delegatedTaskId, newTaskId, "the follow-up run is the new task's");
		const newTask = created[2]!.payload;
		assert.deepEqual(
			{ id: newTask.id, threadId: newTask.threadId, childThreadId: newTask.childThreadId, runId: newTask.runId, completionWake: newTask.completionWake, completionDelivery: newTask.completionDelivery, status: newTask.status, result: newTask.result, prompt: newTask.prompt },
			{ id: newTaskId, threadId: parentId, childThreadId: childId, runId: "run:parent:14", completionWake: "always", completionDelivery: { state: "pending", observedByRunId: null }, status: "running", result: null, prompt: "Rebase onto main." },
			"owned by the sending run, its completion pending delivery",
		);
		assert.deepEqual(followUp({ ...disposed, completionDelivery: { state: "pending", observedByRunId: null } }), [], "a deliverable task without a result keeps its follow-ups: its own completion wakes the parent");
		assert.deepEqual(followUp({ ...disposed, completionDelivery: undefined }), [], "so does one with no delivery state yet");
		assert.equal(followUp({ ...disposed, status: "completed", result: "done", completionDelivery: { state: "delivered", observedByRunId: null } }).length, 4, "after a result a follow-up is a new task, as before");
		assert.equal(followUp(disposed, { createdBy: "user", creationSource: "web", senderThreadId: undefined }).length, 4, "also when the user continues the child");
		assert.deepEqual(followUp(disposed, { senderThreadId: "thread:coordinator" }), [], "another thread's agent message is no follow-up of the parent");
		assert.deepEqual(followUp(disposed, { notification: { source: { kind: "monitor" }, outcome: "updated" } }), [], "nor a monitor's notification");
		assert.deepEqual(followUp(disposed, { restartContinuationOfRunId: "run:child:4" }), [], "nor a restart's continuation, which stays its run's task");

		// task_status and task_cancel resolve a task named by part of its id or by its child, run as bundled.
		const serverFn = (name: string) => {
			const start = server.indexOf(`function ${name}(`);
			return server.slice(start, server.indexOf("\n}\n", start) + 2);
		};
		const resolveSource = between(server, "\tconst resolveTaskId = ", "\tconst loadCaller = ");
		const failureName = /yield\* ([\w$]+)\("task_not_found"/.exec(resolveSource)![1]!;
		const threadTasks: Record<string, any>[] = [];
		const { delegatedTaskMatches, resolveTaskId } = new Function(
			"fn",
			"loadTasks",
			failureName,
			`${serverFn("delegatedTaskMatches")}\n${serverFn("newestDelegatedTasks")}\n${resolveSource}\nreturn { delegatedTaskMatches, resolveTaskId };`,
		)(
			() => (body: unknown) => body,
			(threadId: string, taskIds: unknown) => (assert.equal(taskIds, undefined, "every task of the thread"), effect(threadTasks.filter((task) => task.threadId === threadId || task.threadId === "elsewhere"))),
			(code: string, message: string) => ({
				*[Symbol.iterator]() {
					throw Object.assign(new Error(message), { code });
				},
			}),
		);
		const werkzeugeChild = "thread:delegated-task:command%3Amcp%3Aa1933538-3b98-47bc-852c-0358a6e42848%3Adelegate-task%3A06818319-12fa-48c5-9e63-e9d9e8b8edbe";
		const werkzeuge = { id: "node:delegated-task:command%3Amcp%3Aa1933538-3b98-47bc-852c-0358a6e42848%3Adelegate-task%3A06818319-12fa-48c5-9e63-e9d9e8b8edbe", origin: "app_owned", threadId: parentId, childThreadId: werkzeugeChild, title: "Werkzeuge", status: "completed", startedAt: "2026-11-16T10:23:22.811Z" };
		const rebase = { ...werkzeuge, id: "node:delegated-task:command%3Amcp%3Ab2c33702-2858-46c5-8773-90be22444b06%3Athread-send%3Aa330d203-4935-4bb0-953d-3f5991303e51", status: "running", startedAt: "2026-11-17T05:59:27.563Z" };
		const sibling = { ...werkzeuge, id: "node:delegated-task:command%3Amcp%3Aa1933538-3b98-47bc-852c-0358a6e42848%3Adelegate-task%3A11111111-0000-4000-8000-000000000001", childThreadId: "thread:delegated-task:command%3Amcp%3Aa1933538-3b98-47bc-852c-0358a6e42848%3Adelegate-task%3A11111111-0000-4000-8000-000000000001", title: "Kommentar", startedAt: "2026-11-16T09:00:00.000Z" };
		const remote = { ...werkzeuge, id: "node:delegated-task:remote-77777777", childThreadId: null, title: "Remote", startedAt: "2026-11-15T09:00:00.000Z" };
		const native = { ...werkzeuge, id: "node:native:55555555", origin: "provider_native", childThreadId: null };
		const foreign = { ...werkzeuge, id: "node:delegated-task:99999999-foreign", threadId: "elsewhere" };
		threadTasks.push(werkzeuge, rebase, sibling, remote, native, foreign);
		const ids = (query: string) => delegatedTaskMatches(threadTasks.slice(0, 4), query).map((task: { id: string }) => task.id);
		assert.deepEqual(ids("06818319-12fa-48c5-9e63-e9d9e8b8edbe"), [werkzeuge.id], "the incident's call: the last UUID of the task id");
		assert.deepEqual(ids(" A330D203 "), [rebase.id], "any case, trimmed");
		assert.deepEqual(ids("command%253Amcp%253Ab2c33702"), [rebase.id], "encoded parts are compared decoded");
		assert.deepEqual(ids(`[Werkzeuge](t3-thread://v2/env-1/${werkzeugeChild})`), [rebase.id], "the child's link names its newest task");
		assert.deepEqual(ids(`https://app.t3.codes/threads/env-1/${encodeURIComponent(werkzeugeChild)}`), [rebase.id], "so does its hosted link");
		assert.deepEqual(ids("thread:delegated-task:command:mcp:a1933538-3b98-47bc-852c-0358a6e42848:delegate-task:06818319"), [rebase.id], "so does part of the child's decoded id");
		assert.deepEqual(ids("thread:delegated-task:command:mcp:a1933538"), [werkzeuge.id, rebase.id, sibling.id], "a part two children share names all their tasks");
		assert.deepEqual(ids("a1933538"), [werkzeuge.id, sibling.id], "a part task ids share is ambiguous");
		assert.deepEqual(ids("remote-77777777"), [remote.id], "a remote task has no child thread");
		for (const vague of ["delegate-task", "06818", "0681 8319", "zzzz9999", ""]) assert.deepEqual(ids(vague), [], vague);
		const resolve = (taskId: string, scopeThread = parentId) => {
			try {
				return resolveTaskId({ thread: { threadId: scopeThread } }, taskId).next().value;
			} catch (error) {
				return error as Error & { code: string };
			}
		};
		assert.equal(resolve(werkzeuge.id), werkzeuge.id, "an exact id is taken as is");
		assert.equal(resolve("06818319-12fa-48c5-9e63-e9d9e8b8edbe"), werkzeuge.id);
		assert.equal(resolve(werkzeugeChild), rebase.id);
		const ambiguous = resolve("a1933538") as Error & { code: string };
		assert.equal(ambiguous.code, "task_not_found");
		assert.equal(ambiguous.message, `a1933538 names 2 delegated tasks of thread ${parentId}: ${werkzeuge.id} (Werkzeuge, completed); ${sibling.id} (Kommentar, completed). Pass one of their taskIds.`);
		const unknown = resolve("zzzz9999") as Error & { code: string };
		assert.equal(unknown.code, "task_not_found");
		assert.equal(unknown.message, `Thread ${parentId} has no delegated task zzzz9999. Its newest: ${rebase.id} (Werkzeuge, running); ${werkzeuge.id} (Werkzeuge, completed); ${sibling.id} (Kommentar, completed); ${remote.id} (Remote, completed).`, "newest first, only this thread's app-owned tasks");
		assert.match((resolve("55555555") as Error).message, /has no delegated task 55555555\./, "a native subagent is no delegated task");
		assert.match((resolve("99999999-foreign") as Error).message, /has no delegated task 99999999-foreign\./, "nor another thread's task");
		assert.equal((resolve("06818319", "thread:empty") as Error).message, "Thread thread:empty has no delegated task 06818319. It started none.");
		assert.ok(server.includes('requireThreadScope(callerScope, "task_status");\n\t\t\treturn yield* readTask(scope, yield* resolveTaskId(scope, taskId), false, true);'), "task_status resolves first");
		assert.ok(server.includes('requireThreadScope(callerScope, "task_cancel");\n\t\t\tinput = {\n\t\t\t\t...input,\n\t\t\t\ttaskId: yield* resolveTaskId(scope, input.taskId)\n\t\t\t};'), "task_cancel resolves before every use of its id");

		// A queued follow-up promoted to steer the running turn (thread 7761f101, 2026-11-19): runs 6 and 7
		// never started, ended cancelled, and their messages moved into run 5. The orchestrator's chunk, patched and as t3 ships it.
		const orchestratorFile = fileOf(PATCHES.find((patch) => patch.name === "promoted-task-delivered")!);
		const promotedChunk = patched.get(orchestratorFile)!;
		const orchestratorFn = (name: string, body = promotedChunk) => {
			const start = body.indexOf(`function ${name}(`);
			return body.slice(start, body.indexOf("\n}\n", start) + 2);
		};
		/** A service method's generator: `const name = fn("…")(function* … });` without the binding. */
		const orchestratorMethod = (start: string, body = promotedChunk) => {
			const at = body.indexOf(start);
			return body.slice(at, body.indexOf("\n\t});\n", at) + 4).replace(/^const [\w$]+ = /, "").trimEnd().replace(/;$/, "");
		};
		const promotedIntoRun = new Function(`${orchestratorFn("promotedIntoRun")}\nreturn promotedIntoRun;`)();
		const promotedTaskResult = new Function(`${orchestratorFn("promotedTaskResult")}\nreturn promotedTaskResult;`)();
		const running = { id: "run:child:5", ordinal: 5, status: "running", startedAt: "2026-11-19T16:41:02.088Z", userMessageId: "message:5", delegatedTaskId: "node:delegated-task:first", providerInstanceId: "pi", providerThreadId: "provider-thread:child" };
		const promoted = { ...running, id: "run:child:6", ordinal: 6, status: "cancelled", startedAt: null, completedAt: "2026-11-19T16:46:39.082Z", userMessageId: "message:6", delegatedTaskId: "node:delegated-task:followup" };
		const childRuns = [running, promoted];
		const moved = [{ id: "message:5", role: "user", runId: running.id }, { id: "message:6", role: "user", runId: running.id }];
		const stayed = [{ id: "message:6", role: "user", runId: promoted.id }];
		assert.equal(promotedIntoRun(childRuns, moved, promoted), running, "the run its message was moved into");
		assert.equal(promotedIntoRun(childRuns, stayed, promoted), undefined, "a queued message removed from the queue stays with its run");
		assert.equal(promotedIntoRun(childRuns, moved, { ...promoted, startedAt: "2026-11-19T16:46:00.000Z" }), undefined, "a run that ran and was stopped is cancelled");
		assert.equal(promotedIntoRun(childRuns, moved, { ...promoted, status: "queued" }), undefined, "a queued run is still queued");
		assert.equal(promotedIntoRun(childRuns, moved, running), undefined);
		assert.equal(promotedIntoRun(childRuns, [], promoted), undefined, "its message not loaded: no guess");
		assert.equal(promotedIntoRun(childRuns, [{ id: "message:6", runId: null }], promoted), undefined);
		assert.equal(promotedIntoRun([promoted], moved, promoted), undefined, "the run it moved into is not in view");
		assert.equal(
			promotedTaskResult(running),
			"Delivered: the message was moved from the queue into the child's running turn (run run:child:5, task node:delegated-task:first), so it started no run of its own. The child's reply comes with that run: t3_thread_wait with runId run:child:5 waits for it.",
		);
		assert.match(promotedTaskResult({ ...running, delegatedTaskId: undefined }), /running turn \(run run:child:5\), so/, "a run no task owns");

		// The follow-up task's end, run as bundled with the bundle's own run helpers and recording stand-ins for the rest.
		const isAwaitedWork = /\.some\(([\w$]+)\)/.exec(orchestratorFn("runOutcome"))![1]!;
		const runHelpers = new Function(
			"deps",
			`with (deps) { ${["runOutcome", "delegatedTaskTerminalStatus", "monitorUpdateRunIds", "delegatedTaskReportRuns", "reportRunsRead", "resultOfRun", "subagentResultForRun", "cancelCoversRun"].map((name) => orchestratorFn(name)).join("\n")}\nreturn { runOutcome, delegatedTaskTerminalStatus, delegatedTaskReportRuns, reportRunsRead, subagentResultForRun, cancelCoversRun }; }`,
		)({
			[isAwaitedWork]: () => true,
			latestProviderTurnForAttempt: () => undefined,
			toEpochMillis: Date.parse,
			withExecutedModelNote: (text: string) => text,
			withStopNotice: (_projection: unknown, _run: unknown, text: string) => text,
			subagentStopNotice: () => undefined,
			runRanAfter: (a: { ordinal: number }, b: { ordinal: number }) => a.ordinal > b.ordinal,
		});
		// t3's task-run selection (RestartBackgroundNote.ts), as t3code defines it: an unstarted cancelled run is the result only when nothing else is.
		const taskRunHelpers = {
			delegatedTaskRuns: (projection: { runs: { delegatedTaskId?: string }[] }, taskId: string) => projection.runs.filter((r) => r.delegatedTaskId === taskId),
			delegatedTaskResultRun: (runs: Record<string, any>[]) => {
				const sorted = runs.toSorted((a, b) => b.ordinal - a.ordinal);
				const awaited = sorted.filter((r) => !(r.status === "cancelled" && r.startedAt === null) && !(r.status === "queued" && r.queueHeld === true));
				return awaited.find((r) => ["preparing", "starting", "running", "waiting"].includes(r.status)) ?? awaited.find((r) => r.status === "queued") ?? awaited[0] ?? sorted[0];
			},
			delegatedTaskAwaitsWork: () => false,
		};
		const followupTask = { id: promoted.delegatedTaskId, origin: "app_owned", threadId: parentId, runId: "run:parent:175", childThreadId: childId, driver: "pi", providerInstanceId: "pi", status: "pending", result: null, completionWake: "always", completionDelivery: { state: "pending", observedByRunId: null } };
		const finalizeTask = (runs: Record<string, unknown>[], messages: Record<string, unknown>[], body = promotedChunk) => {
			const written: Record<string, any>[] = [];
			const messageReads: unknown[] = [];
			const finalize = new Function("deps", `with (deps) { return ${orchestratorMethod('const finalizeAppOwnedSubagentTask = fn("Orchestrator.finalizeAppOwnedSubagentTask")', body)}; }`)({
				...runHelpers,
				...taskRunHelpers,
				fn: () => (generator: unknown) => generator,
				now: effect("2026-11-19T16:46:39.100Z"),
				promotedIntoRun,
				promotedTaskResult,
				childAwaitsRestartContinuation: () => effect(false),
				SUBAGENT_RESULT_TURN_ITEM_TYPES: ["assistant_message"],
				projectionStore: {
					getThreadRecords: (threadId: string, fields: string[], filter?: { messageIds?: string[] }) => {
						if (threadId !== childId) return effect({ subagents: [followupTask], nodes: [], turnItems: [] });
						if (filter?.messageIds !== undefined) return (messageReads.push([fields, filter]), effect({ messages: messages.filter((message) => filter.messageIds!.includes(message.id as string)) }));
						return effect({ messages: [], turnItems: [], providerTurns: [], attempts: [], contextTransfers: [] });
					},
				},
				readDelegatedCompletionPlanRecords: () => effect({ parentRun: { id: "run:parent:175", providerInstanceId: "pi" }, thread: { id: parentId, providerInstanceId: "pi" } }),
				planDelegatedCompletionDelivery: ({ updatedTask }: { updatedTask: unknown }) => effect({ task: updatedTask, offer: false }),
				idAllocator: { allocate: { contextTransfer: () => effect("transfer:1") } },
				contextSourcePointForRun: (_projection: unknown, run: { id: string }) => ({ threadId: childId, runId: run.id }),
				delegatedCompletionPlanEvents: () => [],
				writeSystemEvents: (events: Record<string, any>[]) => (written.push(...events), effect()),
				releaseFinishedDelegateSessions: () => effect(),
				offerDelegatedCompletionDelivery: () => effect(),
			});
			// t3's child controls hold only monitor and completion-wake user messages: the moved one is not among them.
			const child = { thread: { id: childId, lineage: { relationshipToParent: "subagent", parentThreadId: parentId }, forkedFrom: { type: "node", nodeId: originalId } }, runs, messages: [], subagents: [], providerThreads: [] };
			assert.equal(finalize(child, { task: followupTask, syncRunId: promoted.id }).next().done, true);
			return Object.assign(written, { messageReads });
		};
		const unpatchedEnd = finalizeTask(childRuns, moved, texts.get(orchestratorFile)!).find((event) => event.type === "subagent.updated")!.payload;
		assert.deepEqual([unpatchedEnd.status, unpatchedEnd.result], ["cancelled", "Child task ended with status cancelled."], "t3 alone ends the promoted task cancelled");
		const delivered = finalizeTask(childRuns, moved);
		assert.deepEqual(delivered.messageReads, [[["messages"], { messageIds: ["message:6"] }]], "only the queued run's own message is read");
		const settled = delivered.find((event) => event.type === "subagent.updated")!.payload;
		assert.equal(settled.status, "completed", "not cancelled: its message reached the child");
		assert.equal(settled.result, promotedTaskResult(running));
		assert.equal(delivered.find((event) => event.type === "context-transfer.created")!.payload.sourcePoint.runId, promoted.id, "its result is its own run's: the task of run 5 delivers that run's");
		const removed = finalizeTask(childRuns, stayed).find((event) => event.type === "subagent.updated")!.payload;
		assert.deepEqual([removed.status, removed.result], ["cancelled", "Child task ended with status cancelled."], "a message removed from the queue still ends its task cancelled");
		const stoppedRun = finalizeTask([running, { ...promoted, startedAt: "2026-11-19T16:46:00.000Z" }], moved);
		assert.equal(stoppedRun.find((event) => event.type === "subagent.updated")!.payload.status, "cancelled", "so does a run that was stopped while it ran");
		assert.deepEqual(stoppedRun.messageReads, [], "a run that ran reads no message");

		// t3_thread_wait on such a run, run as bundled: it waits for the run the message was moved into.
		const waitSource = orchestratorMethod('const waitForThread = fn("ThreadManagementService.waitForThread")');
		// Effect's stream plumbing under the bundler's (build-specific) names: any name the stand-ins below lack and the global scope does not define.
		const plumbing: any = new Proxy(function () {}, {
			get: (_target, key) => (key === "pipe" ? () => effect({ _tag: "None" }) : undefined),
			apply: () => plumbing,
		});
		const withPlumbing = (deps: Record<string, unknown>) =>
			new Proxy(deps, {
				has: (target, key) => key in target || (typeof key === "string" && !(key in globalThis)),
				get: (target, key) => (key in target ? target[key as string] : key === Symbol.unscopables ? undefined : plumbing),
			});
		const streamFilter = /([\w$]+)\(\(stored\) => untilDelegatedWorkSettled/.exec(waitSource)![1]!;
		const isTerminal = (status: string) => ["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(status);
		const waitFor = (runs: Record<string, any>[], messages: Record<string, unknown>[], runId: string) => {
			const loads: unknown[][] = [];
			const filters: ((stored: unknown) => boolean)[] = [];
			const wait = new Function("deps", `with (deps) { return ${waitSource}; }`)(withPlumbing({
				fn: () => (body: unknown) => body,
				fnUntraced: (body: unknown) => body,
				promotedIntoRun,
				isTerminalRunStatus: isTerminal,
				latestRun: (projection: { runs: { ordinal: number }[] }) => projection.runs.toSorted((a, b) => b.ordinal - a.ordinal)[0],
				latestRestartContinuation: (_runs: unknown, run: unknown) => run,
				mapError: () => undefined,
				orchestrator: { getThreadEventSequence: () => effect(41), restartContinuationPending: () => effect(false), streamStoredEventsFrom: () => "stream" },
				getProjectThreadRecords: (_input: unknown, fields: string[], filter?: unknown) => (loads.push([fields, filter]), effect({ runs, messages })),
				[streamFilter]: (predicate: (stored: unknown) => boolean) => (filters.push(predicate), plumbing),
				[/const waited = ([\w$]+)\(yield\* wait\);/.exec(waitSource)![1]!]: (value: unknown) => value,
				isSome: (option: { _tag: string }) => option._tag === "Some",
			}));
			const step = wait({ projectId: "project", threadId: childId, runId, timeoutMs: 1_000 }).next();
			assert.equal(step.done, true);
			return { result: step.value, loads, hears: (id: string) => filters[0]!({ event: { type: "run.updated", payload: { id } } }) };
		};
		const answered = waitFor([{ ...running, status: "completed" }, promoted], moved, promoted.id);
		assert.deepEqual([answered.result.run.id, answered.result.timedOut], [running.id, false], "the run its message joined, once that run ended");
		assert.deepEqual(answered.loads.filter(([fields]) => (fields as string[]).includes("messages")), [[["messages"], { messageIds: ["message:6"] }]], "only the selected run's message is read");
		const ongoing = waitFor(childRuns, moved, promoted.id);
		assert.deepEqual([ongoing.result.run.id, ongoing.result.timedOut], [running.id, true], "still running: the wait goes on with that run");
		assert.ok(ongoing.hears(running.id), "the followed run's updates end the wait");
		assert.ok(ongoing.hears(promoted.id));
		assert.ok(!ongoing.hears("run:child:7"), "another run's do not");
		const cancelled = waitFor(childRuns, stayed, promoted.id);
		assert.deepEqual([cancelled.result.run.id, cancelled.result.run.status, cancelled.result.timedOut], [promoted.id, "cancelled", false], "a message removed from the queue: its run, cancelled");
		const plain = waitFor([{ ...running, status: "completed" }], moved, running.id);
		assert.equal(plain.result.run.id, running.id);
		assert.deepEqual(plain.loads.filter(([fields]) => (fields as string[]).includes("messages")), [], "a run that ran reads no message");

		// Every bundler-suffixed identifier ($N) introduced by a patch must exist in its target chunk;
		// `node --check` only checks syntax and would miss a ReferenceError like String$2 -> String$1.
		for (const patch of PATCHES) {
			const path = fileOf(patch);
			const origText = texts.get(path)!;
			for (const [find, replace] of patch.edits) {
				const findIds = new Set(find.match(/\b[A-Za-z_][A-Za-z0-9_]*\$\d+\b/g) ?? []);
				for (const id of new Set(replace.match(/\b[A-Za-z_][A-Za-z0-9_]*\$\d+\b/g) ?? [])) {
					if (findIds.has(id)) continue;
					assert.ok(
						new RegExp(`\\b${id.replace("$", "\\$")}\\b`).test(origText),
						`patch ${patch.name} introduces ${id} which is not defined in ${path}`,
					);
				}
			}
		}

		const dir = mkdtempSync(join(tmpdir(), "t3-bundle-"));
		try {
			for (const [path, patchedText] of patched) {
				const file = join(dir, path.replaceAll("/", "_"));
				writeFileSync(file, patchedText);
				execFileSync(process.execPath, ["--check", file]);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	// t3's MCP bridge, as t3 writes it out for Pi, calling an MCP server that answers after the call's
	// tool ended, through a global dispatcher with Pi's idle timeouts (here 400 ms; undici's coarse timers
	// cut at about 1 s) and Pi's undici fetch (Pi installs it as the global one).
	test("t3's Pi bridge waits for a tool call longer than Pi's HTTP idle timeout, and its signal still ends it", { skip: !existsSync(original) && "t3 not installed" }, async () => {
		const { texts, fileOf, patched } = patchInstalled();
		const file = fileOf(PATCHES.find((patch) => patch.name === "bridge-long-calls")!);
		/** The bridge's client: its section of the extension source, the template literal evaluated as t3 writes the file, its types stripped. */
		const bridgeClient = (bundle: string, start: string) => {
			const section = bundle.slice(bundle.indexOf(start), bundle.indexOf("export default async function t3McpExtension("));
			const written = new Function(`return \`${section}\`;`)() as string;
			return new Function("fetch", "PROTOCOL", "parseSseOrJson", `${stripTypeScriptTypes(written)}\nreturn createMcpClient;`)(undiciFetch, "2025-06-18", (body: string) => JSON.parse(body));
		};
		const patchedClient = bridgeClient(patched.get(file)!, "// Pi's global HTTP dispatcher (undici)");
		const originalClient = bridgeClient(texts.get(file)!, "function createMcpClient(");
		const calls: string[] = [];
		const server = createServer((req, res) => {
			let body = "";
			req.on("data", (chunk) => (body += chunk));
			req.on("end", () => {
				const { id, params } = JSON.parse(body);
				calls.push(`${params.name} ${req.headers.authorization}`);
				const timer = setTimeout(() => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result: { structuredContent: { status: "completed" } } })), 2_500);
				res.on("close", () => clearTimeout(timer));
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
		const pi = getGlobalDispatcher();
		setGlobalDispatcher(new Agent({ headersTimeout: 400, bodyTimeout: 400 }));
		try {
			const wait = (client: (endpoint: string, token: string) => { callTool: Function }, signal?: AbortSignal) => client(endpoint, "secret").callTool("t3_thread_wait", { threadId: "thread-1", timeoutMs: 2_500 }, signal);
			await assert.rejects(wait(originalClient), /fetch failed/, "unpatched, Pi's idle timeout cuts the call");
			assert.deepEqual(await wait(patchedClient), { structuredContent: { status: "completed" } }, "patched, the call gets its answer");
			await assert.rejects(wait(patchedClient, AbortSignal.timeout(300)), { name: "TimeoutError" }, "the call's signal still ends it");
			assert.deepEqual(calls, ["t3_thread_wait Bearer secret", "t3_thread_wait Bearer secret", "t3_thread_wait Bearer secret"]);
			const other = await undiciFetch(endpoint, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 9, params: { name: "other" } }) }).catch((error: Error) => error);
			assert.match(String(other), /fetch failed/, "other requests keep Pi's idle timeout");
		} finally {
			setGlobalDispatcher(pi);
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		}
		// Without a global dispatcher (none set on this undici), the bridge sends its requests as before.
		const bare = new Function(`${stripTypeScriptTypes(new Function(`return \`${patched.get(file)!.slice(patched.get(file)!.indexOf("function bridgeDispatch()"), patched.get(file)!.indexOf("function createMcpClient("))}\`;`)() as string)}\nreturn bridgeDispatch;`)();
		const saved = Object.getOwnPropertyDescriptor(globalThis, Symbol.for("undici.globalDispatcher.2"));
		assert.ok(saved?.writable, "undici's global dispatcher slot is writable");
		const slot = globalThis as unknown as Record<symbol, unknown>;
		const legacy = slot[Symbol.for("undici.globalDispatcher.1")];
		try {
			slot[Symbol.for("undici.globalDispatcher.2")] = undefined;
			slot[Symbol.for("undici.globalDispatcher.1")] = undefined;
			assert.deepEqual(bare(), {});
			slot[Symbol.for("undici.globalDispatcher.1")] = { compose: () => "legacy" };
			assert.deepEqual(bare(), { dispatcher: "legacy" }, "an older undici's slot");
		} finally {
			slot[Symbol.for("undici.globalDispatcher.2")] = saved!.value;
			slot[Symbol.for("undici.globalDispatcher.1")] = legacy;
		}
	});

	// The Pi adapter's prompt records, as bundled: a message t3 wrote itself carries Pi's notification origin.
	// t3_thread_wait's timeout result, the handler run as bundled (2026-11-19/20: a coordinator asked 6 h, t3 ended every
	// wait after 60 min without saying so, and re-waited children whose runs had long completed).
	describe("t3_thread_wait reports a timeout", { skip: !existsSync(original) && "t3 not installed" }, () => {
		const HOUR = 60 * 60_000;
		const { fileOf, patched } = patchInstalled();
		const server = patched.get(fileOf(PATCHES.find((patch) => patch.name === "thread-wait-report")!))!;
		const contracts = patched.get(fileOf(PATCHES.find((patch) => patch.name === "thread-wait-report-contract")!))!;
		/** What `yield*` returns inside the bundled generators: Effect stand-ins that finish with a value at once. */
		const done = (value?: unknown) => {
			const stub = { *[Symbol.iterator]() { return value; }, pipe: () => stub };
			return stub;
		};
		const fnSource = (name: string) => {
			const start = server.indexOf(`function ${name}(`);
			return server.slice(start, server.indexOf("\n}\n", start) + 2);
		};
		const handlerStart = server.indexOf('waitForThread: fn("OrchestratorMcpService.waitForThread")(') + 'waitForThread: fn("OrchestratorMcpService.waitForThread")('.length;
		const handlerSource = server.slice(handlerStart, server.indexOf(",\n\t\tinterruptThread:", handlerStart) - 1);
		const run = (id: string, ordinal: number, status: string) => ({ id, ordinal, status });
		type Waited = { run: unknown; timedOut: boolean; resultRun?: unknown };
		/** Calls t3_thread_wait with `input`: t3's wait ends as `waited`, the thread's records are `records`. */
		const callWait = (waited: Waited, records: Record<string, unknown> = {}, input: Record<string, unknown> = {}, state = "working") => {
			const calls = { waited: [] as Record<string, any>[], records: [] as unknown[][] };
			const handler = new Function("deps", `with (deps) { return ${handlerSource}; }`)({
				fn: () => (body: unknown) => body,
				loadScopedThread: () => done({ parent: undefined, target: { thread: { projectId: "project:1" } } }),
				threadManagement: {
					waitForThread: (arg: Record<string, any>) => (calls.waited.push(arg), done(waited)),
					getThreadRecords: (...arg: unknown[]) => (calls.records.push(arg), done({ runs: [], subagents: [], providerThreads: [], messages: [], ...records })),
				},
				mapError: () => undefined,
				threadManagementFailure: undefined,
				loadTasks: () => done([]),
				latestRun: (projection: { runs: { ordinal: number }[] }) => projection.runs.toSorted((a, b) => b.ordinal - a.ordinal)[0],
				runOutcome: (r: { status: string }) => r.status,
				delegatedTaskProgress: () => ({ state }),
				DEFAULT_WAIT_TIMEOUT_MS: 10 * 60_000,
				MAX_WAIT_TIMEOUT_MS: HOUR,
				ORCHESTRATOR_MCP_RUNNING_TASK_NEXT: "end your turn",
				waitTimeoutReport: new Function(`${fnSource("waitTimeoutReport")}\nreturn waitTimeoutReport;`)(),
				threadWaitReport: new Function(`${fnSource("threadWaitReport")}\nreturn threadWaitReport;`)(),
			});
			const step = handler({}, { threadId: "thread:child", ...input }).next();
			assert.ok(step.done, "the handler yields only to effects");
			return { calls, result: step.value as Record<string, any> };
		};
		const completed = run("run:1", 1, "completed");
		const running = run("run:2", 2, "running");

		test("the contract and the tool description carry the report and the cap", () => {
			assert.ok(contracts.includes("holding: ArraySchema(String$1)"));
			assert.ok(contracts.includes("\toutput: optional(Json),\n\t/** On timeout: the timeout asked for, the one applied and the server's maximum. */\n\ttimeout: optional(Struct({\n\t\trequestedMs: Finite,\n\t\teffectiveMs: Finite,\n\t\tmaxMs: Finite,\n\t\tcapped: Boolean$1\n\t})),"), "after t3's own `output`");
			assert.ok(contracts.includes("\tnote: optional(String$1)\n});\nconst OrchestratorMcpThreadInterruptInput = "));
			// The description as the module evaluates it, with the bundle's own cap.
			const maxMs = Number(/\nconst MAX_WAIT_TIMEOUT_MS = ([^;]+);/.exec(server)![1]);
			const toolStart = server.indexOf('const ThreadWaitTool = ');
			const descriptionSource = /\tdescription: (.+),\n/.exec(server.slice(toolStart))![1]!;
			const description = new Function("MAX_WAIT_TIMEOUT_MS", `return ${descriptionSource};`)(maxMs) as string;
			assert.ok(description.includes(`The server waits at most ${maxMs / 1000} seconds per call, whatever \`timeoutMs\` asks (the result then says \`capped\`).`), description);
			assert.ok(description.startsWith("Wait for a thread's run to finish. No `runId`: the latest, also one that already ended;"), "thread-wait-description's part stays");
			assert.ok(!server.includes("On timeout, with `next` end your turn; without, call again."), "the old sentence is replaced");
			assert.ok(server.includes("An immediate re-wait with nothing changed gains nothing."));
		});

		test("a settled wait returns at once with its result: no timeout report, no extra reads", () => {
			for (const input of [{}, { runId: "run:1" }, { untilDelegatedWorkSettled: true }, { timeoutMs: 6 * HOUR }]) {
				const { calls, result } = callWait({ run: completed, timedOut: false, resultRun: completed }, { subagents: [{ id: "task:1", status: "running" }] }, input);
				assert.equal(result.timedOut, false);
				assert.equal(result.status, "completed");
				assert.equal(result.runId, "run:1");
				assert.deepEqual(Object.keys(result).sort(), ["resultRun", "runId", "status", "threadId", "timedOut"]);
				assert.equal(calls.records.length, 0, "nothing is read for a result");
			}
			const { result } = callWait({ run: null, timedOut: false }, {}, { timeoutMs: 6 * HOUR });
			assert.deepEqual(result, { threadId: "thread:child", runId: null, status: "idle", timedOut: false });
		});

		test("the timeout applied is the requested one up to the maximum, and a timeout says so", () => {
			const cases: [number | undefined, number, boolean][] = [
				[undefined, 10 * 60_000, false],
				[5_000, 5_000, false],
				[HOUR, HOUR, false],
				[HOUR + 1, HOUR, true],
				[6 * HOUR, HOUR, true],
				[0, 1, false],
				[-5, 1, false],
			];
			for (const [requested, effective, capped] of cases) {
				const { calls, result } = callWait({ run: running, timedOut: true }, { runs: [running] }, requested === undefined ? {} : { timeoutMs: requested });
				assert.equal(calls.waited[0]!.timeoutMs, effective, `asked ${requested}`);
				assert.deepEqual(result.timeout, { requestedMs: requested ?? 10 * 60_000, effectiveMs: effective, maxMs: HOUR, capped });
				assert.equal(/above the server maximum of 3600000 ms: this wait ended after 3600000 ms/.test(result.note), capped, `asked ${requested}`);
			}
		});

		test("a timeout carries the thread's status, its latest run and the work state", () => {
			const { calls, result } = callWait({ run: running, timedOut: true }, { runs: [completed, running] }, { untilDelegatedWorkSettled: true }, "working");
			assert.equal(result.timedOut, true);
			assert.equal(result.status, "running");
			assert.deepEqual(result.thread, { status: "running", latestRun: { runId: "run:2", status: "running" }, work: "working", holding: [] });
			assert.match(result.note, /^The latest run run:2 is still running and nothing settled within 600000 ms: do independent work or end your turn instead of waiting again\.$/);
			assert.deepEqual(calls.records[0], ["thread:child", ["runs", "messages", "subagents", "providerThreads"], { messageRoles: ["user"], monitorNotificationsOnly: true }]);

			// The selected run is an older one: the thread's status is the latest run's, the result's `status` the selected run's.
			const older = callWait({ run: running, timedOut: true }, { runs: [running, run("run:3", 3, "completed")] }, { runId: "run:2" });
			assert.equal(older.result.status, "running");
			assert.equal(older.result.thread.status, "completed");
			assert.match(older.result.note, /^The latest run run:3 is already completed: read its result with t3_thread_read\.$/);

			// No run: idle.
			const none = callWait({ run: null, timedOut: true }, {});
			assert.deepEqual(none.result.thread, { status: "idle", latestRun: null, work: "working", holding: [] });
			assert.equal(none.result.note, "The thread has no run.");
		});

		test("a wait on a completed run that times out names what holds it (the 2026-11-20 children that 'long completed')", () => {
			const subagents = [
				{ id: "task:running", title: "N6", status: "running" },
				{ id: "task:waiting", title: null, status: "waiting" },
				{ id: "task:pending", title: "P", status: "pending" },
				{ id: "task:undelivered", title: "L2-Review", status: "completed", completionDelivery: { state: "pending" } },
				{ id: "task:claimed", title: "C", status: "failed", completionDelivery: { state: "claimed" } },
				{ id: "task:delivered", title: "D", status: "completed", completionDelivery: { state: "delivered" } },
				{ id: "task:idle", title: "I", status: "idle", completionDelivery: { state: "pending" } },
				{ id: "task:disposed", title: "X", status: "cancelled", completionDelivery: { state: "disposed" } },
			];
			const providerThreads = [
				{
					pendingBackgroundTasks: [
						{ taskId: "bg:daemon", kind: "background_task", description: "git fsmonitor--daemon" },
						{ taskId: "bg:loop", kind: "subagent" },
						{ taskId: "bg:command", kind: "command", description: "npm test" },
						{ taskId: "bg:monitor", kind: "monitor" },
						{ taskId: "bg:released", kind: "background_task", awaited: false },
						{ taskId: "bg:awaited-command", kind: "command", awaited: true, description: "build" },
					],
				},
				{},
			];
			const { result } = callWait({ run: completed, timedOut: true }, { runs: [completed], subagents, providerThreads }, { untilDelegatedWorkSettled: true }, "waiting_for_children");
			assert.equal(result.status, "completed");
			assert.equal(result.thread.work, "waiting_for_children");
			assert.deepEqual(result.thread.holding, [
				"task task:running (N6): running",
				"task task:waiting: waiting",
				"task task:pending (P): pending",
				"task task:undelivered (L2-Review): its result is not delivered yet",
				"task task:claimed (C): its result is not delivered yet",
				"background_task bg:daemon: git fsmonitor--daemon",
				"subagent bg:loop",
				"command bg:awaited-command: build",
			]);
			assert.match(result.note, /^The latest run run:1 is already completed; the wait was held by what the holding list names .* Read the result with t3_thread_read instead of waiting again\.$/);

			// Nothing holds a completed run: the plain case never times out, but a run completed after the wait began is read, not waited for.
			const none = callWait({ run: completed, timedOut: true }, { runs: [completed] });
			assert.deepEqual(none.result.thread.holding, []);
			assert.match(none.result.note, /is already completed: read its result/);
		});

		test("a long holding list is cut and the cap note comes first", () => {
			const subagents = Array.from({ length: 25 }, (_, i) => ({ id: `task:${i}`, title: `T${i}`, status: "running" }));
			const { result } = callWait({ run: completed, timedOut: true }, { runs: [completed], subagents }, { timeoutMs: 6 * HOUR });
			assert.equal(result.thread.holding.length, 21);
			assert.equal(result.thread.holding[19], "task task:19 (T19): running");
			assert.equal(result.thread.holding[20], "and 5 more");
			assert.match(result.note, /^timeoutMs 21600000 is above the server maximum of 3600000 ms: this wait ended after 3600000 ms\. No single wait lasts longer, so waiting again is not a longer wait\. The latest run/);
		});

		test("a timed-out wait on a thread no task owns has no `next`, but the report", () => {
			const { result } = callWait({ run: running, timedOut: true }, { runs: [running] });
			assert.equal(result.next, undefined, "no owned task: no next");
			assert.ok(result.thread && result.timeout && result.note);
		});
	});

	test("t3's own messages reach Pi as notifications, the user's (also relayed by t3) as prompts", { skip: !existsSync(original) && "t3 not installed" }, () => {
		const { fileOf, patched } = patchInstalled();
		const text = patched.get(fileOf(PATCHES.find((patch) => patch.name === "notification-origin")!))!;
		const fnStart = text.indexOf("function piPromptOrigin(");
		const piPromptOrigin = new Function(`${text.slice(fnStart, text.indexOf("\n}\n", fnStart) + 2)}\nreturn piPromptOrigin;`)();
		// The messages t3 dispatches (Orchestrator wakes, UsageLimitRecoveryWorker, restart continuations, async answers, typed messages).
		const wake = { createdBy: "agent", creationSource: "server" };
		const asyncAnswer = { createdBy: "user", creationSource: "server" };
		const typed = { createdBy: "user", creationSource: "user" };
		const continuation = { createdBy: "agent", creationSource: "provider" };
		assert.deepEqual(piPromptOrigin(wake), { origin: "notification" });
		assert.deepEqual(piPromptOrigin(asyncAnswer), {}, "the user's answer relayed by t3 is the user's");
		assert.deepEqual(piPromptOrigin(typed), {});
		assert.deepEqual(piPromptOrigin(continuation), {});

		// steerTurn, run as bundled with recording stand-ins: the record it sends to Pi.
		const start = text.indexOf('steerTurn: fn("PiAdapter.steerTurn")(') + 'steerTurn: fn("PiAdapter.steerTurn")('.length;
		const steerSource = text.slice(start, text.indexOf("}, (effect, steerInput) =>", start) + 1);
		// Effect's gen under the bundler's (build-specific) name.
		const gen = /withPermits\(1\)\(([\w$]+)\(function\*/.exec(steerSource)![1]!;
		const done = (value?: unknown) => ({ *[Symbol.iterator]() { return value; } });
		const steer = (message: Record<string, unknown>) => {
			const sent: unknown[] = [];
			const turn = { providerTurn: { id: "turn-1" }, settleProbeGeneration: 0 };
			const steerTurn = new Function("deps", `with (deps) { return ${steerSource}; }`)({
				threadState: { activeTurn: turn },
				protocolError: (detail: string) => done(assert.fail(detail)),
				parsePiCompactCommand: () => null,
				resolvePromptPayload: (text: string) => done({ message: text, images: [] }),
				sessionEventPermit: { withPermits: () => (effect: unknown) => effect },
				[gen]: (body: () => Generator) => ({ [Symbol.iterator]: body }),
				sendPrompt: (prompt: { record: unknown }) => done(void sent.push(prompt.record)),
				piPromptOrigin,
			});
			const run = steerTurn({ providerTurnId: "turn-1", message: { text: "Delegated task t1 [completed]:\ndone", attachments: [], ...message } });
			while (!run.next().done);
			assert.equal(turn.settleProbeGeneration, 1, "the steer ran to its end");
			return sent;
		};
		assert.deepEqual(steer(wake), [{ type: "prompt", message: "Delegated task t1 [completed]:\ndone", origin: "notification", streamingBehavior: "steer" }]);
		assert.deepEqual(steer(typed), [{ type: "prompt", message: "Delegated task t1 [completed]:\ndone", streamingBehavior: "steer" }], "a user who quotes a wake is still the user");
	});
});

describe("keeping t3 patched", () => {
	test("a failed run's notification names the App Management fix when macOS refused the write, else the error", () => {
		const refused = Object.assign(new Error("EPERM: operation not permitted, open '/Applications/T3.app/Contents/Resources/app.asar.rewrite'"), { code: "EPERM" });
		assert.equal(
			notPatchedMessage(refused, "/usr/local/bin/node"),
			"t3 is not patched for the harness: macOS blocked /usr/local/bin/node (App Management). Allow it in System Settings › Privacy & Security › App Management, or run `npm run patch-t3` in a terminal.",
		);
		assert.equal(notPatchedMessage(new Error(`t3 changed: ${"x".repeat(300)}`), "node"), `t3 is not patched for the harness: t3 changed: ${"x".repeat(148)}`);
		assert.equal(notPatchedMessage("odd", "node"), "t3 is not patched for the harness: odd");
	});

	test("restarts a t3 its update just started, asks one running longer, leaves others alone", () => {
		assert.equal(afterPatch(["questions"], undefined), "none", "not running: it loads the patches when it starts");
		assert.equal(afterPatch([], 5), "none", "nothing applied: the running t3 has the patches");
		assert.equal(afterPatch(["questions"], 0), "restart");
		assert.equal(afterPatch(["questions"], RESTART_WINDOW_S - 1), "restart");
		assert.equal(afterPatch(["questions"], RESTART_WINDOW_S), "notify", "it may be in the middle of work");
		assert.equal(afterPatch(["dialogs", "questions"], 86_400), "notify");
	});

	test("reads ps elapsed times", () => {
		assert.equal(elapsedSeconds("00:07"), 7);
		assert.equal(elapsedSeconds("01:59"), 119);
		assert.equal(elapsedSeconds("21:13:15"), 21 * 3600 + 13 * 60 + 15);
		assert.equal(elapsedSeconds("3-00:00:01"), 3 * 86_400 + 1);
	});

	test("finds the app's main process by its executable, not a helper started with arguments, also with more than 1 MB of ps output", async () => {
		// A symlink to a signed system binary, outside any `.app` bundle: a copy is killed at launch, and
		// a bundle makes Gatekeeper ask about a damaged app. `ps` shows the path it was started by.
		const dir = mkdtempSync(join(tmpdir(), "t3-running-"));
		// Characters a regular expression would read as syntax, as in "T3 Code (Nightly).app".
		const main = join(dir, "Fake T3 (Nightly) [x]+.*");
		symlinkSync("/usr/bin/yes", main);
		const helper = spawn(main, ["--type=helper"], { stdio: "ignore" });
		await withHugePs(async () => {
			try {
				await new Promise((resolve) => setTimeout(resolve, 200));
				assert.equal(startedAgoS(main), undefined, "only a helper with arguments runs");
				const running = spawn(main, [], { stdio: "ignore" });
				try {
					await new Promise((resolve) => setTimeout(resolve, 200));
					const ago = startedAgoS(main);
					assert.ok(ago !== undefined && ago >= 0 && ago < 5, `started ${ago}s ago`);
				} finally {
					running.kill();
				}
			} finally {
				helper.kill();
				rmSync(dir, { recursive: true, force: true });
			}
			assert.equal(startedAgoS("/Applications/Not Installed.app/Contents/MacOS/Not Installed"), undefined);
		});
	});

	test("finds the app's main process when the check runs inside it (a t3 session applying a patch)", async () => {
		// The main process is a shell started without arguments; the check runs in its child.
		const dir = mkdtempSync(join(tmpdir(), "t3-ancestor-"));
		const main = join(dir, "Fake T3 (Nightly)");
		symlinkSync("/bin/sh", main);
		try {
			const shell = spawn(main, [], { stdio: ["pipe", "pipe", "inherit"] });
			let out = "";
			shell.stdout.on("data", (chunk) => (out += chunk));
			const check = `import(${JSON.stringify(new URL("../scripts/patch-t3.ts", import.meta.url).href)}).then((m) => console.log(String(m.startedAgoS(${JSON.stringify(main)}))))`;
			shell.stdin.end(`${JSON.stringify(process.execPath)} -e '${check}'\n`);
			await new Promise((resolve) => shell.on("exit", resolve));
			const ago = Number(out.trim());
			assert.ok(Number.isFinite(ago) && ago >= 0 && ago < 30, `started ${out.trim()}s ago`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the LaunchAgent is a valid plist that watches the app's folder and runs at load", () => {
		const dir = mkdtempSync(join(tmpdir(), "launch-agent-"));
		try {
			const plist = join(dir, "agent.plist");
			const app = "/Applications/T3 Code & <Beta>.app";
			writeFileSync(plist, launchAgent({ node: "/usr/bin/node", script: "/repo/scripts/patch-t3.ts", app, log: "/logs/patch-t3.log" }));
			execFileSync("plutil", ["-lint", plist]);
			const parsed = JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", plist], { encoding: "utf8" }));
			assert.deepEqual(parsed, {
				Label: LAUNCH_AGENT,
				ProgramArguments: ["/usr/bin/node", "/repo/scripts/patch-t3.ts", app],
				WatchPaths: ["/Applications"],
				RunAtLoad: true,
				StandardOutPath: "/logs/patch-t3.log",
				StandardErrorPath: "/logs/patch-t3.log",
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("patches an app that is not running, keeps t3's original once, and is idempotent", async () => {
		const dir = mkdtempSync(join(tmpdir(), "t3-app-"));
		try {
			const app = join(dir, "T3 Test.app");
			const archive = join(app, "Contents/Resources/app.asar");
			mkdirSync(dirname(archive), { recursive: true });
			writeArchive(archive, { ...chunks, "apps/server/dist/other.mjs": "export {};\n" });
			const original = readFileSync(archive);
			assert.match(
				await keepPatched(app, tell),
				new RegExp(`^patched ${Object.keys(chunks).join(", ").replaceAll(".", "\\.")} \\(${ALL.join(", ")};`),
			);
			assert.deepEqual(readFileSync(`${archive}.pre-pi-harness`), original);
			for (const path of Object.keys(chunks)) assert.equal(readFile(archive, path).toString(), patchedChunk(path), path);
			assert.equal(readFile(archive, "apps/server/dist/other.mjs").toString(), "export {};\n");
			assert.equal(await keepPatched(app, tell), "already patched");
			assert.deepEqual(told, [], "t3 is not running: nothing to tell");
			assert.deepEqual(readFileSync(`${archive}.pre-pi-harness`), original, "the backup stays t3's own archive");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("patches an archive whose earlier patches are applied, and changes nothing when one file's anchor broke", async () => {
		const dir = mkdtempSync(join(tmpdir(), "t3-app-"));
		try {
			const app = join(dir, "T3 Test.app");
			const archive = join(app, "Contents/Resources/app.asar");
			mkdirSync(dirname(archive), { recursive: true });
			// An archive patched before the delegate_task and background-items patches existed: only the adapter chunk is patched.
			const fork = (patch: Patch) => patch.name.startsWith("delegate-") || patch.name.startsWith("background-items") || patch.name.startsWith("background-released") || patch.name === "background-tasks-from-pi";
			const adapterChunk = "apps/server/dist/chunk0.mjs";
			const earlier = patchBundle(chunks[adapterChunk]!, chunkPatches[adapterChunk]!.filter((patch) => !fork(patch))).text;
			writeArchive(archive, { ...chunks, [adapterChunk]: earlier });
			const original = readFileSync(archive);
			assert.match(await keepPatched(app, tell), /\(questions-capability, delegate-fork-runtime, delegate-fork-schema, delegate-fork-tool, delegate-template-schema, delegate-template-tool, delegate-template-runtime, background-items, background-items-contract, background-items-caller, handoff-waits-for-run, thread-identity-search, background-released, background-released-contract, background-released-holds, effect-slot-handback, keyed-lock-contended, background-tasks-from-pi, followup-after-disposed-delivery, task-id-resolution, promoted-task-delivered, promoted-run-wait, thread-wait-description, thread-wait-report-contract, thread-wait-report, bridge-long-calls, antigravity-plugins, antigravity-plugins-mcp-only, antigravity-plugin-agent, antigravity-no-native-subagents, followup-held-for-child-work, followup-held-for-child-work-status, antigravity-restart-after-interrupt, antigravity-lost-session-backstop, antigravity-session-lost-update, acp-session-lost-retry, acp-steer-declined-while-agent-asks, antigravity-question-blocked-backstop, mcp-core-tools-listed, delegate-banned-models, task-failed-recovery-contract, task-failed-recovery, delegate-idle-children-contract, delegate-idle-children, isolation-guidance-schema, isolation-guidance-tool, isolation-guidance-prompt, pending-answers-in-order, secret-outlives-turn, secret-outlives-turn-answer, secret-outlives-turn-note;/);
			assert.ok(!existsSync(`${archive}.pre-pi-harness`), "an already patched archive is not t3's own");
			for (const path of Object.keys(chunks)) assert.equal(readFile(archive, path).toString(), patchedChunk(path), path);

			// t3 changed the MCP service: no chunk is patched, the adapter's included.
			const toolChunk = Object.keys(chunks).find((path) => chunks[path]!.includes("resolveTargetRechecking"))!;
			writeArchive(archive, { ...chunks, [toolChunk]: chunks[toolChunk]!.replace("task: taskPrompt(input),", "task: buildTask(input),") });
			const broken = readFileSync(archive);
			await assert.rejects(keepPatched(app, tell), /delegate-fork-tool patch\): expected the anchor once, found it 0 times/);
			assert.equal(told.length, 1);
			assert.match(told[0]!, /^t3 is not patched for the harness: t3 changed \(delegate-fork-tool patch\)/);
			assert.deepEqual(readFileSync(archive), broken);
			assert.notDeepEqual(broken, original);

			// A file a patch edits that is found twice (or not at all) is not guessed.
			writeArchive(archive, { ...chunks, "apps/server/dist/copy.mjs": chunks[toolChunk]! });
			const ambiguous = readFileSync(archive);
			assert.throws(() => patchApp(app), /expected one bundled server file containing fn\("OrchestratorMcpService\.delegateTask"\), found 2; nothing patched/);
			assert.deepEqual(readFileSync(archive), ambiguous);
			writeArchive(archive, Object.fromEntries(Object.entries(chunks).filter(([path]) => path !== toolChunk)));
			assert.throws(() => patchApp(app), /found 0; nothing patched/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
