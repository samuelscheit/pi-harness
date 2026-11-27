import { createHash } from "node:crypto";
import { cpSync, existsSync, linkSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { packedFiles, readFile, readHeader } from "../../scripts/lib/asar.ts";

/**
 * Runs the installed T3 server's own ACP adapter (`makeAcpAdapterV2`) with its own Antigravity flavor
 * (`makeAntigravityAcpAdapterFlavor`), patched or not, in this process. Only agy's process is fake: a
 * scripted runtime whose prompts, loads and cancels the test decides. The source below is appended
 * to the server chunk that defines the flavor and imports the adapter, so it is written in that
 * chunk's dialect: Effect's functions under the bundler's (build-specific) names.
 */
const HARNESS_SOURCE = String.raw`
export function __piAcpHarness(agent, hooks) {
	// This build's names of Effect.gen, Effect.fail, Deferred.succeed, Queue.unbounded and Effect.runFork (runForkWith on an empty context): the line to update when t3's bundle renames them.
	const [gen$1, fail$1, succeed$1, unbounded$2, runFork] = [gen, fail$2, succeed$2, unbounded$1, runForkWith(empty$1())];
	const log = { prompts: [], loads: [], cancels: [] };
	const SESSION = "agy-session-1";
	let runtimeOrdinal = 0;
	const started = (sessionId) => ({ sessionId, initializeResult: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: "Antigravity ACP Server", version: "1.5.16" } }, sessionSetupResult: { sessionId }, modelConfigId: void 0 });
	const fakeRuntime = (input) => gen$1(function* () {
		const ordinal = ++runtimeOrdinal;
		let sessionUpdate = () => void_;
		let elicit = () => void_;
		// agy refuses every prompt while its running prompt waits for an answer.
		let asking = false;
		const events = yield* unbounded$2();
		const handle = () => void_;
		return {
			handleRequestPermission: handle, handleElicitation: (handler) => sync(() => { elicit = handler; }), handleMcpConnect: handle, handleMcpMessage: handle, handleMcpDisconnect: handle, handleMcpNotification: handle,
			handleReadTextFile: handle, handleWriteTextFile: handle, handleCreateTerminal: handle, handleTerminalOutput: handle, handleTerminalWaitForExit: handle, handleTerminalKill: handle,
			handleTerminalRelease: handle, handleElicitationComplete: handle, handleUnknownExtRequest: handle, handleUnknownExtNotification: handle, handleExtRequest: handle, handleExtNotification: handle,
			handleSessionUpdate: (handler) => sync(() => { sessionUpdate = handler; }),
			initialize: succeed({ protocolVersion: 1 }),
			start: () => succeed(started(SESSION)),
			getEvents: () => fromQueue(events),
			drainEvents: void_,
			getModeState: succeed(void 0),
			getConfigOptions: succeed([]),
			configOptionChanges: fromQueue(events),
			loadSession: (sessionId) => promise(() => Promise.resolve(agent.load?.(ordinal) ?? true)).pipe(tap(() => sync(() => log.loads.push(ordinal))), flatMap((loaded) => loaded ? succeed(started(sessionId)) : fail$1(AcpRequestError.internalError("Mock load failure")))),
			resumeSession: () => fail$1(AcpRequestError.internalError("no resume")),
			forkSession: () => fail$1(AcpRequestError.internalError("no fork")),
			listSessions: () => succeed({ sessions: [] }),
			closeSession: () => succeed({}),
			deleteSession: () => succeed({}),
			listProviders: succeed({ providers: [] }),
			setProvider: () => succeed({}),
			disableProvider: () => succeed({}),
			logout: succeed({}),
			prompt: (_payload, promptOptions) => gen$1(function* () {
				log.prompts.push(ordinal);
				if (promptOptions?.dispatched !== void 0) yield* succeed$1(promptOptions.dispatched, void 0);
				if (asking) return yield* fail$1(new AcpRequestError({ code: -32603, errorMessage: "Can't add this prompt to session " + SESSION + ": the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again", method: "session/prompt" }));
				let answer = yield* promise(() => Promise.resolve(agent.prompt(ordinal)));
				if (answer.asks !== void 0) {
					asking = true;
					// "unseen": t3 has not received the question yet when the next prompt reaches agy.
					if (answer.asks === "question") runFork(elicit({ sessionId: SESSION, toolCallId: "call-question", mode: "form", message: "The agent has a question.", requestedSchema: { type: "object", properties: { q1: { type: "string", title: "Pick a color", oneOf: [{ const: "1", title: "Red" }, { const: "2", title: "Blue" }] } } } }, { requestId: "elicitation-" + ordinal }).pipe(tap(() => sync(() => { asking = false; })), tap(() => input.onOutgoingResponse?.("elicitation-" + ordinal) ?? void_)));
					answer = yield* promise(() => answer.answered);
					asking = false;
				}
				for (const text of answer.texts ?? []) yield* sessionUpdate({ sessionId: SESSION, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } });
				// agy ends every reply with a usage update.
				if (!answer.sessionNotFound && answer.stopReason !== "cancelled") yield* sessionUpdate({ sessionId: SESSION, update: { sessionUpdate: "usage_update", used: 1, size: 1000 } });
				if (answer.sessionNotFound) return yield* fail$1(new AcpRequestError({ code: -32603, errorMessage: "Internal error", data: { details: "Session not found: " + SESSION }, method: "session/prompt" }));
				return { stopReason: answer.stopReason ?? "end_turn" };
			}),
			cancel: sync(() => { log.cancels.push(ordinal); asking = false; agent.cancel?.(ordinal); }),
			setMode: () => succeed({}),
			setSessionModel: () => succeed({}),
			setConfigOption: () => succeed({}),
			setModel: () => succeed({}),
			request: () => succeed({}),
			notify: () => void_
		};
	});
	const random = { uuidV4: () => succeed(crypto.randomUUID()), nextIntUnsafe: () => 4, randomBytes: (size) => succeed(new Uint8Array(size)) };
	let allocated = 0;
	const services = (effect) => effect.pipe(
		provideService(SecureRandom, random),
		provideService(FileSystem, {}),
		provideService(ChildProcessSpawner, {}),
		provideService(IdAllocatorV2, { derive, allocate: { plan: () => succeed("plan:" + ++allocated), runtimeRequest: () => succeed("request:" + ++allocated) } }),
		provideService(ProviderHost, { resolveAttachmentPath: () => succeed(void 0), resolveExtractedTextPath: () => succeed(void 0), paths: { attachmentsDir: "/tmp", stateDir: "/tmp" } }),
		provideService(McpProviderSessions, { read: () => succeed(void 0), takeHtmlRender: () => succeed(void 0), clearToolResults: () => void_, recoversToolResultImages: () => void_ })
	);
	const run = (effect) => new Promise((resolve, reject) => runFork(services(effect).pipe(onExit((exit) => sync(() => isSuccess$1(exit) ? resolve(exit.value) : reject(squash(exit.cause)))))));
	const flavor = makeAntigravityAcpAdapterFlavor({ profileDirectory: void 0, host: { paths: { attachmentsDir: "/tmp" } }, withProcess: (_release, effect) => effect, makeRuntime: fakeRuntime, random, defaultModel: succeed(void 0), fileSystem: {}, path: {} });
	const instanceId = "antigravity";
	const threadId = "thread-session-loss";
	const modelSelection = { instanceId, model: "antigravity-default" };
	const runtimePolicy = { runtimeMode: "full-access", interactionMode: "default", cwd: "/tmp" };
	return new Promise((resolveControls, rejectControls) => {
		const events = [];
		const waiters = new Set();
		const nextEvent = () => new Promise((resolve) => waiters.add(resolve));
		let close;
		const closed = new Promise((resolve) => { close = resolve; });
		run(scoped(gen$1(function* () {
			const testHooks = hooks?.beforeSessionLossRetry === void 0 ? void 0 : { beforeSessionLossRetry: () => promise(() => Promise.resolve(hooks.beforeSessionLossRetry())) };
			const adapter = yield* makeAcpAdapterV2({ instanceId, flavor, selfInvocation: { command: "node", args: [] }, ...testHooks === void 0 ? {} : { testHooks } });
			const session = yield* adapter.openSession({ threadId, providerSessionId: "provider-session-loss", modelSelection, runtimePolicy });
			const providerThread = yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
			yield* session.events.pipe(runForEach((event) => sync(() => {
				events.push(event);
				for (const waiter of waiters) waiter();
				waiters.clear();
			})), forkScoped);
			const turnInput = (ordinal) => ({ threadId, runId: "run:" + ordinal, runOrdinal: ordinal, providerTurnOrdinal: ordinal, attemptId: "attempt:" + ordinal, rootNodeId: "node:" + ordinal, providerThread, message: { createdBy: "user", creationSource: "web", messageId: "message:" + ordinal, text: "message " + ordinal, attachments: [] }, modelSelection, runtimePolicy, appThread: { id: threadId, providerInstanceId: instanceId, modelSelection, runtimeMode: "full-access", interactionMode: "default", lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId } } });
			let seen = 0;
			const runningTurnId = async (ordinal) => {
				const running = (event) => event.type === "provider_turn.updated" && event.providerTurn.status === "running" && event.providerTurn.id.endsWith("%3Aturn%3A" + ordinal);
				while (!events.some(running)) await nextEvent();
				return events.find(running).providerTurn.id;
			};
			resolveControls({
				log,
				startTurn: (ordinal) => run(session.startTurn(turnInput(ordinal))),
				turnEvents: async () => {
					for (;;) {
						const end = events.findIndex((event, index) => index >= seen && event.type === "turn.terminal");
						if (end !== -1) {
							const turn = events.slice(seen, end + 1);
							seen = end + 1;
							return turn;
						}
						await nextEvent();
					}
				},
				interrupt: async (ordinal) => run(session.interruptTurn({ providerThread, providerTurnId: await runningTurnId(ordinal) })),
				steer: async (ordinal, text) => {
					const providerTurnId = await runningTurnId(ordinal);
					return run(session.steerTurn({ threadId, runId: "run:" + ordinal, providerThread, providerTurnId, message: { createdBy: "agent", creationSource: "server", messageId: "steer:" + ordinal, text, attachments: [] } }).pipe(as("steered"), catch_((error) => succeed(error._tag))));
				},
				respond: (requestId, answers) => run(session.respondToRuntimeRequest({ requestId, answers })),
				events: () => events,
				waitForEvent: async (matches) => {
					while (!events.some(matches)) await nextEvent();
				},
				close
			});
			yield* promise(() => closed);
		}))).catch(rejectControls);
	});
}
`;

export interface AgyPromptAnswer {
	/** Agent message chunks, in order. */
	readonly texts?: string[];
	readonly stopReason?: "end_turn" | "cancelled";
	/** Fail the prompt as agy does once it dropped the session (-32603, `Session not found: <id>`). */
	readonly sessionNotFound?: boolean;
	/**
	 * The prompt waits on an `ask_question` answer until `answered` settles, refusing every other prompt
	 * meanwhile as agy does; `cancel` ends the wait. "question" sends t3 the `elicitation/create`,
	 * "unseen" does not (the question crossed the next prompt on the wire).
	 */
	readonly asks?: "question" | "unseen";
}

export interface AgyQuestionAnswer {
	readonly asks: "question" | "unseen";
	/** The prompt's answer once the question is answered or the prompt cancelled. */
	readonly answered: Promise<AgyPromptAnswer>;
}

export interface FakeAgy {
	/** The answer of a prompt sent to the `runtimeOrdinal`-th agy process (1-based). */
	prompt(runtimeOrdinal: number): AgyPromptAnswer | AgyQuestionAnswer | Promise<AgyPromptAnswer>;
	/** Whether `session/load` succeeds on that process (default: it does). */
	load?(runtimeOrdinal: number): boolean | Promise<boolean>;
	cancel?(runtimeOrdinal: number): void;
}

export interface TurnEvent {
	readonly type: string;
	readonly status?: string;
	readonly failure?: { readonly message: string };
	readonly turnItem?: { readonly type: string; readonly text?: string };
	readonly providerTurn?: { readonly id: string; readonly status: string };
}

export interface AcpHarness {
	/** Which agy process (1-based) each prompt, `session/load` and `session/cancel` went to. */
	readonly log: { prompts: number[]; loads: number[]; cancels: number[] };
	startTurn(ordinal: number): Promise<void>;
	/** The next turn's events, through its `turn.terminal`. */
	turnEvents(): Promise<TurnEvent[]>;
	interrupt(ordinal: number): Promise<void>;
	/** Steer turn `ordinal` with a t3 notification; the adapter's error tag when it refuses. */
	steer(ordinal: number, text: string): Promise<"steered" | string>;
	waitForEvent(matches: (event: TurnEvent & Record<string, unknown>) => boolean): Promise<void>;
	/** Answer the runtime request `requestId` (a question card) as the user. */
	respond(requestId: string, answers: Record<string, unknown>): Promise<void>;
	/** Every event so far. */
	events(): ReadonlyArray<Record<string, unknown>>;
	close(): void;
}

export type AcpHarnessFactory = (agent: FakeAgy, hooks?: { beforeSessionLossRetry?: () => unknown }) => Promise<AcpHarness>;

/** The installed server's chunks and the packages they import, extracted once per archive. */
function extractInstalledServer(archive: string): string {
	const { size, mtimeMs } = statSync(archive);
	const root = join(tmpdir(), `pi-harness-t3-server-${createHash("sha256").update(`${archive}:${size}:${mtimeMs}`).digest("hex").slice(0, 16)}`);
	const dist = join(root, "apps", "server", "dist");
	if (existsSync(root)) return dist;
	const staging = `${root}.${process.pid}`;
	for (const { path } of packedFiles(readHeader(archive).header)) {
		if (path.endsWith(".map") || !(path.startsWith("apps/server/dist/") || path.startsWith("node_modules/"))) continue;
		mkdirSync(dirname(join(staging, path)), { recursive: true });
		writeFileSync(join(staging, path), readFile(archive, path));
	}
	// Native packages live outside the archive.
	const resources = dirname(archive);
	cpSync(join(resources, "app.asar.unpacked"), staging, { recursive: true });
	if (existsSync(join(resources, "node_modules"))) cpSync(join(resources, "node_modules"), join(staging, "node_modules"), { recursive: true, force: false });
	try {
		renameSync(staging, root);
	} catch (error) {
		// A parallel test run extracted it first.
		rmSync(staging, { recursive: true, force: true });
		if (!existsSync(root)) throw error;
	}
	return dist;
}

const FLAVOR = "function makeAntigravityAcpAdapterFlavor(";

/**
 * Loads the installed server with `chunks` (archive path → text: the flavor's chunk and the ACP
 * adapter's, patched or not) in place of its own, the harness appended to the flavor's chunk. The
 * chunks import each other by file name, so each variant is a directory of its own: hard links to
 * the installed files (the same module URLs' neighbors, no copies), the given chunks written over them.
 */
export async function loadAcpHarness(archive: string, chunks: Map<string, string>): Promise<AcpHarnessFactory> {
	const dist = extractInstalledServer(archive);
	const sources = new Map([...chunks].map(([path, text]) => [path.slice("apps/server/dist/".length), text.includes(FLAVOR) ? text.replace(/\n\/\/# sourceMappingURL=.*\s*$/, "\n") + HARNESS_SOURCE : text]));
	const entry = [...sources].find(([, text]) => text.includes(FLAVOR))?.[0];
	if (entry === undefined) throw new Error(`no chunk defines ${FLAVOR}`);
	const hash = createHash("sha256");
	for (const [name, text] of [...sources].sort()) hash.update(`${name}\0${text}\0`);
	const variant = `${dist}-pi-harness-${hash.digest("hex").slice(0, 16)}`;
	if (!existsSync(variant)) {
		const staging = `${variant}.${process.pid}`;
		rmSync(staging, { recursive: true, force: true });
		for (const name of readdirSync(dist, { recursive: true, encoding: "utf8" })) {
			const from = join(dist, name);
			if (statSync(from).isDirectory()) mkdirSync(join(staging, name), { recursive: true });
			else {
				mkdirSync(dirname(join(staging, name)), { recursive: true });
				// A link would share the installed file's content: the given chunks are new files.
				if (sources.has(name)) writeFileSync(join(staging, name), sources.get(name)!);
				else linkSync(from, join(staging, name));
			}
		}
		try {
			renameSync(staging, variant);
		} catch (error) {
			// A parallel test run made it first.
			rmSync(staging, { recursive: true, force: true });
			if (!existsSync(variant)) throw error;
		}
	}
	return ((await import(pathToFileURL(join(variant, entry)).href)) as { __piAcpHarness: AcpHarnessFactory }).__piAcpHarness;
}
