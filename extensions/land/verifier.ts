// The verifier: one per repository, the only place a landing is tested (after it landed). It runs as
// a launchd agent (cli.ts `verifier install`), not inside T3 or Pi: T3 server restarts killed every
// background job and land run, and launchd restarts the verifier after a crash, a reboot or a new
// harness release. All it knows lives in the common git dir: its state (`land-verifier.json`,
// written after every step) and the reds with the state of their fix requests (`land-red.json`,
// one atomic write each). A restart resumes: the round in progress runs again (its commands are
// idempotent), a red already open is not opened twice, a request not yet delivered is.
//
// One tick:
// 1. Finish or undo a landing's move that was killed midway (land.ts), deliver pending requests.
// 2. When the target moved: in the verifier's own checkout at the newest target commit (intermediate
//    commits are skipped), first the blockers: the configuration parses, `verifier.prepare` passes,
//    the affected commands can be selected (`{crates}` reads `cargo metadata`). A failing blocker is
//    a red of its own, bisected like any; the round waits (the last verified commit stays) until the
//    target moves again. Then the affected commands for the paths changed since the last verified
//    commit, and every open red's own command. A failure is compared with the open reds of its
//    template by signature (signature.ts): known lines are someone's red already, lines no open red
//    has are a new breakage; a red closes when its command passes or its lines are gone in two runs.
//    A new breakage runs once more (passing: a flake), then the first-parent range is bisected with
//    that command alone, the culprit confirmed (it fails again, its parent passes again), mapped to
//    its landing (landings.jsonl) or to how it reached the target without one, and the red opened.
//    At the end of the round the new reds go out in one request to the one fix thread: the thread
//    the open reds went to, else (none open, or it was deleted) a new thread on the fix model that
//    gets every open red. Never one thread per red, culprit or landing: a breakage of many items
//    (a lint rule over every file) is one request. What T3 cannot take now is retried, backing
//    off up to an hour. Never reverted.
// 3. Otherwise, at night or when the machine has been idle, the whole suite runs once it is older
//    than `fullEveryHours` (and open reds of the whole suite on a newer commit), at background
//    priority, yielding to a round between commands and bisection steps whenever the target moved.

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Affected, affectedCommands, type Unit } from "./affected.ts";
import { CONFIG_PATH, configAt, type LandConfig, loadConfig, verifierWorktree } from "./config.ts";
import type { Dispatcher } from "./dispatch.ts";
import { changedPaths, checkout, git, isAncestor, lines, out, revParse } from "./git.ts";
import { directMove } from "./guard.ts";
import { recoverMoves } from "./move.ts";
import { type Culprit, fixThread, landingOf, type Red, readJson, readReds, redPath, updateReds, writeJsonAtomic } from "./ledger.ts";
import { newLines, signature } from "./signature.ts";
import { tail, targetRef } from "./test-changed.ts";

export interface RunResult {
	exitCode: number | null;
	output: string;
	timedOut: boolean;
}

export interface VerifierDeps {
	/** Run a shell command (the configuration's environment already applied) in `cwd`; throws when the verifier is stopping. */
	run(command: string, cwd: string, options: { timeoutMs: number; background: boolean }): Promise<RunResult>;
	dispatch: Dispatcher;
	now(): number;
	/** The 1-minute load average per CPU. */
	load(): number;
	log(line: string): void;
}

export interface VerifierState {
	/** The newest target commit whose round ended. */
	verified: string | null;
	/** The round in progress (a restart runs it again). */
	round?: { target: string; from: string; startedAt: string };
	/** The target commit a blocker failed at: the round waits for the target to move. */
	blockedAt?: string;
	/** Per command, the newest commit it passed at (the most recently passed `MAX_PASSED`). */
	passedAt: Record<string, string>;
	/** Since when the load has stayed below `idleLoad`. */
	idleSince: number | null;
	/** The last complete run of the whole suite. */
	full?: { sha: string; at: number; ok: boolean };
	/** The run of the whole suite in progress: the commands done so far (it yields to rounds). */
	fullCycle?: { started: number; done: string[]; ok: boolean };
	flakes: { command: string; sha: string; at: string }[];
}

const MAX_FLAKES = 50;
const MAX_PASSED = 5_000;
const DIFF_LINES = 300;
/** A fix request lists at most this many commands, shows this many outputs and this many culprit diffs (one breakage can fail every file). */
const MESSAGE_COMMANDS = 30;
const MESSAGE_OUTPUTS = 4;
const MESSAGE_DIFFS = 3;
/** Delivery attempts after which an undelivered request is announced (it keeps being retried). */
const ANNOUNCE_AFTER = 6;
/** The pause before the next delivery attempt of a fix request: 30 s doubling up to an hour, for good. */
const backoff = (attempts: number) => Math.min(3_600_000, 30_000 * 2 ** (attempts - 1));

/** The blockers: checks of the verifier's own, run before a round's commands (`exec` knows them by key). */
const CONFIG: Unit = { key: CONFIG_PATH, command: `parse ${CONFIG_PATH}`, template: CONFIG_PATH };
const PREPARE_KEY = "verifier.prepare";
const SELECT_KEY = "select the affected commands";

export const statePath = (commonDir: string) => join(commonDir, "land-verifier.json");

export function readState(commonDir: string): VerifierState {
	const state = readJson<Partial<VerifierState>>(statePath(commonDir), {});
	return {
		verified: state.verified ?? null,
		round: state.round,
		blockedAt: state.blockedAt,
		passedAt: state.passedAt ?? {},
		idleSince: state.idleSince ?? null,
		full: state.full,
		fullCycle: state.fullCycle,
		flakes: state.flakes ?? [],
	};
}

type Predicate = (result: RunResult) => boolean;
const fails: Predicate = (result) => result.exitCode !== 0;
const iso = (ms: number) => new Date(ms).toISOString();
const pass = (output = ""): RunResult => ({ exitCode: 0, output, timedOut: false });
const failure = (output: string): RunResult => ({ exitCode: 1, output, timedOut: false });

/** The target moved during a whole-suite bisection: it yields to a round. */
class Yield extends Error {}

export class Verifier {
	repo: string;
	readonly deps: VerifierDeps;
	commonDir = "";
	worktree = "";
	config!: LandConfig;
	state!: VerifierState;
	/** `verifier.prepare`'s result at the commit checked out; its failure fails every command there. */
	private prepared: RunResult = pass();
	/** The paths of the round in progress, and what was selected for them. */
	private roundPaths: string[] = [];
	private selected: Affected | undefined;
	/** Culprits found this round: the next failure in the same range tries them first. */
	private culprits: string[] = [];

	constructor(repo: string, deps: VerifierDeps) {
		this.repo = repo;
		this.deps = deps;
	}

	async init(): Promise<void> {
		const { commonDir, mainCheckout } = await checkout(this.repo);
		this.commonDir = commonDir;
		this.repo = mainCheckout;
		this.state = readState(commonDir);
		// The target's configuration, not the main checkout's files (a diverged local main).
		const own = loadConfig(mainCheckout);
		this.config = (await configAt(mainCheckout, targetRef(own)).catch(() => undefined)) ?? own;
		this.worktree = verifierWorktree(this.config, mainCheckout);
	}

	private save(): void {
		writeJsonAtomic(statePath(this.commonDir), this.state);
	}

	private log(line: string): void {
		this.deps.log(line);
	}

	/** The target's newest commit (fetched first in push mode). */
	async target(): Promise<string> {
		if (this.config.mode === "push") {
			const { remote, target } = this.config;
			const fetched = await git(this.repo, ["fetch", "--quiet", "--no-tags", remote, `+refs/heads/${target}:refs/remotes/${remote}/${target}`], { check: false });
			if (fetched.code !== 0) this.log(`fetch ${remote} ${target} failed: ${(fetched.stderr || fetched.stdout).trim().slice(0, 200)}`);
		}
		const sha = await revParse(this.repo, targetRef(this.config));
		if (!sha) throw new Error(`${targetRef(this.config)} does not exist in ${this.repo}`);
		return sha;
	}

	/** The verifier's checkout at `sha`: made on first use (sparse like the main checkout, then `setup`), cleaned of untracked files, then `prepare`. */
	async checkoutAt(sha: string): Promise<void> {
		const made = !existsSync(join(this.worktree, ".git"));
		if (made) {
			mkdirSync(dirname(this.worktree), { recursive: true });
			await git(this.repo, ["worktree", "prune"], { check: false });
			await git(this.repo, ["worktree", "add", "--force", "--detach", "--no-checkout", this.worktree, sha]);
			if ((await git(this.repo, ["config", "--bool", "core.sparseCheckout"], { check: false })).stdout.trim() === "true") {
				const cone = (await git(this.repo, ["config", "--bool", "core.sparseCheckoutCone"], { check: false })).stdout.trim() !== "false";
				const patterns = lines((await git(this.repo, ["sparse-checkout", "list"], { check: false })).stdout);
				await git(this.worktree, ["sparse-checkout", "set", cone ? "--cone" : "--no-cone", ...patterns]);
			}
		}
		await git(this.worktree, ["checkout", "--quiet", "--force", "--detach", sha]);
		// What one commit's commands left untracked must not reach another's (ignored build caches stay).
		await git(this.worktree, ["clean", "-fdq"], { check: false });
		const { setup, prepare } = this.config.verifier;
		const timeoutMs = this.config.timeoutMinutes * 60_000;
		if (made && setup) {
			const result = await this.deps.run(setup, this.worktree, { timeoutMs, background: false });
			if (result.exitCode !== 0) this.log(`setup failed (${result.exitCode}): ${tail(result.output, 10)}`);
		}
		this.prepared = prepare ? await this.deps.run(prepare, this.worktree, { timeoutMs, background: false }) : pass();
	}

	/** The blockers of a round: the configuration, `prepare` when there is one, the selection. */
	private blockers(): Unit[] {
		const prepare = this.config.verifier.prepare;
		return [CONFIG, ...(prepare ? [{ key: PREPARE_KEY, command: prepare, template: PREPARE_KEY }] : []), { key: SELECT_KEY, command: SELECT_KEY, template: SELECT_KEY }];
	}

	/** Run one unit at the commit checked out: a blocker, or a command (passing where its item or folder does not exist). */
	private async exec(unit: Unit, kind: Red["kind"]): Promise<RunResult> {
		if (unit.key === CONFIG.key) {
			try {
				loadConfig(this.worktree);
				return pass();
			} catch (error) {
				return failure((error as Error).message);
			}
		}
		if (unit.key === PREPARE_KEY) return this.prepared;
		if (unit.key === SELECT_KEY) {
			try {
				this.selected = await affectedCommands(loadConfig(this.worktree), this.roundPaths, { top: this.worktree, exists: (path) => existsSync(join(this.worktree, path)) });
				return pass();
			} catch (error) {
				return failure(`selecting the affected commands failed: ${(error as Error).message}`);
			}
		}
		if (unit.path && !existsSync(join(this.worktree, unit.path))) return pass(`${unit.path} does not exist here`);
		if (this.prepared.exitCode !== 0) return { ...this.prepared, output: `verifier.prepare failed here:\n${this.prepared.output}` };
		const minutes = kind === "full" ? this.config.fullTimeoutMinutes : this.config.timeoutMinutes;
		const started = this.deps.now();
		const result = await this.deps.run(unit.command, this.worktree, { timeoutMs: minutes * 60_000, background: kind === "full" });
		this.log(`${result.exitCode === 0 ? "pass" : result.timedOut ? "TIMEOUT" : "FAIL"} ${Math.round((this.deps.now() - started) / 1000)} s: ${unit.command.slice(0, 160)}`);
		return result;
	}

	/** Whether `predicate` holds for `unit` at `sha` (checked out). */
	private async holds(unit: Unit, kind: Red["kind"], sha: string, predicate: Predicate): Promise<boolean> {
		// A whole-suite bisection takes hours: it yields to a round whenever the target moved.
		if (kind === "full" && (await this.target()) !== this.state.verified) throw new Yield();
		await this.checkoutAt(sha);
		return predicate(await this.exec(unit, kind));
	}

	/**
	 * The first commit of `lower..tip` (first parent) where `predicate` holds, it holding at `tip`.
	 * Where `lower` is not known to be good it runs there first (twice: one false failure must not
	 * clear the range); holding there, the red is older than the range. The culprit is confirmed:
	 * it holds again there and not at the last good commit, else the bisection did not reproduce (a
	 * flaky command) and blames nobody.
	 */
	async bisect(unit: Unit, kind: Red["kind"], lower: string, tip: string, lowerGood: boolean, predicate: Predicate): Promise<{ culprit: string | null; lastGood: string | null; note?: string }> {
		const commits = lines(await out(this.repo, ["rev-list", "--first-parent", "--reverse", `${lower}..${tip}`]));
		const parent = async (sha: string) => (await revParse(this.repo, `${sha}^`)) ?? lower;
		try {
			if (!lowerGood && (await this.holds(unit, kind, lower, predicate)) && (await this.holds(unit, kind, lower, predicate))) return { culprit: null, lastGood: null };
			// A culprit found for another failure of this round, tried first: often one landing breaks several.
			for (const candidate of this.culprits)
				if (commits.includes(candidate) && (await this.holds(unit, kind, candidate, predicate)) && !(await this.holds(unit, kind, await parent(candidate), predicate)))
					return { culprit: candidate, lastGood: await parent(candidate) };
			let good = -1;
			let bad = commits.length - 1;
			while (bad - good > 1) {
				const mid = (good + bad) >> 1;
				if (await this.holds(unit, kind, commits[mid]!, predicate)) bad = mid;
				else good = mid;
			}
			const culprit = commits[bad] ?? tip;
			const lastGood = good < 0 ? lower : commits[good]!;
			if (!(await this.holds(unit, kind, culprit, predicate)) || (await this.holds(unit, kind, lastGood, predicate)))
				return { culprit: null, lastGood: null, note: `bisecting pointed at ${culprit.slice(0, 10)}, but it did not reproduce there (a flaky command?)` };
			this.culprits.push(culprit);
			return { culprit, lastGood };
		} finally {
			await this.checkoutAt(tip);
		}
	}

	/** `command` passed at `sha`: remembered, and its own reds close. */
	private async passed(command: string, sha: string): Promise<void> {
		delete this.state.passedAt[command];
		this.state.passedAt[command] = sha;
		const keys = Object.keys(this.state.passedAt);
		for (const old of keys.slice(0, Math.max(0, keys.length - MAX_PASSED))) delete this.state.passedAt[old];
		if (readReds(this.commonDir).open.some((r) => r.command === command)) await this.close((r) => r.command === command, sha);
	}

	/** Close the open reds `which` selects, at `sha`. */
	private async close(which: (red: Red) => boolean, sha: string): Promise<void> {
		const closed = await updateReds(this.commonDir, (reds) => {
			const gone = reds.open.filter(which);
			for (const red of gone) red.closed = { at: iso(this.deps.now()), sha };
			reds.open = reds.open.filter((red) => !gone.includes(red));
			reds.closed.push(...gone);
			return gone;
		});
		for (const red of closed) this.announce(`GREEN again: \`${red.command}\` passes on ${this.config.target} at ${sha.slice(0, 10)}${red.culprit ? ` (red since ${red.culprit.sha.slice(0, 10)})` : ""}.`);
	}

	/** Run `unit` at `tip` (checked out) and handle its result; whether it passed. */
	async check(unit: Unit, kind: Red["kind"], from: string | null, tip: string): Promise<boolean> {
		const result = await this.exec(unit, kind);
		if (result.exitCode === 0) await this.passed(unit.command, tip);
		else await this.failed(unit, kind, from, tip, result);
		this.save();
		return result.exitCode === 0;
	}

	/**
	 * `unit` failed at `tip`. Against the open reds of its template: lines one of them has are known;
	 * new lines are a new breakage, bisected on their own; its own command's reds whose lines are gone
	 * close. Anything new is confirmed by a second run, and only lines in both runs count (an
	 * ephemeral line never makes or closes a red).
	 */
	private async failed(unit: Unit, kind: Red["kind"], from: string | null, tip: string, first: RunResult): Promise<void> {
		const open = readReds(this.commonDir).open;
		const family = open.filter((red) => red.template === unit.template);
		const own = family.filter((red) => red.command === unit.command);
		const known = new Set(family.flatMap((red) => red.signature));
		// A red of this command without a signature (it fails without saying why) covers whatever it prints.
		const coversAll = own.some((red) => !red.signature.length);
		const lines1 = signature(first.output);
		const gone1 = own.filter((red) => red.signature.length && !red.signature.some((line) => lines1.includes(line)));
		if (family.length && (coversAll || !newLines(lines1, [...known]).length) && !gone1.length) {
			await this.seen(own, tip, first);
			return;
		}
		const second = await this.exec(unit, kind);
		if (second.exitCode === 0) {
			this.log(`flake: ${unit.command} failed once at ${tip.slice(0, 10)} and passed on the rerun`);
			this.state.flakes = [...this.state.flakes, { command: unit.command, sha: tip, at: iso(this.deps.now()) }].slice(-MAX_FLAKES);
			await this.passed(unit.command, tip);
			return;
		}
		const lines2 = signature(second.output);
		const stable = lines1.filter((line) => lines2.includes(line));
		const seen = new Set([...lines1, ...lines2]);
		const gone = own.filter((red) => red.signature.length && !red.signature.some((line) => seen.has(line)));
		if (gone.length) await this.close((red) => gone.some((g) => g.id === red.id), tip);
		const still = own.filter((red) => !gone.includes(red));
		await this.seen(still, tip, second);
		const fresh = coversAll ? [] : newLines(stable, [...known]);
		const brandNew = !family.length || (!still.length && own.length > 0);
		if (!fresh.length && !brandNew) return;
		let lower: string | null;
		let lowerGood: boolean;
		let predicate: Predicate;
		const latest = still.map((red) => red.lastSeen).find((sha) => sha !== tip);
		if (still.length && latest && fresh.length) {
			// The command was red before without these lines: from where it last failed without them.
			lower = latest;
			lowerGood = true;
			predicate = (result) => fails(result) && signature(result.output).some((line) => fresh.includes(line));
		} else {
			const passedAt = this.state.passedAt[unit.command];
			const knownGood = passedAt !== undefined && passedAt !== tip && (await isAncestor(this.repo, passedAt, tip));
			lower = knownGood ? passedAt : from;
			lowerGood = knownGood;
			predicate = fresh.length && family.length ? (result) => fails(result) && signature(result.output).some((line) => fresh.includes(line)) : fails;
		}
		const found = lower && lower !== tip ? await this.bisect(unit, kind, lower, tip, lowerGood, predicate) : { culprit: null, lastGood: null };
		const red: Red = {
			id: randomUUID(),
			key: unit.key,
			command: unit.command,
			template: unit.template,
			...(unit.path ? { path: unit.path } : {}),
			kind,
			signature: fresh.length ? fresh : stable,
			since: iso(this.deps.now()),
			seenAt: tip,
			lastSeen: tip,
			culprit: found.culprit ? await this.culprit(found.culprit) : null,
			lastGood: found.lastGood,
			output: tail(second.timedOut ? `${second.output}\n(timed out)` : second.output, 60),
			...("note" in found && found.note ? { note: found.note } : {}),
			dispatch: { state: "pending", attempts: 0, nextAt: 0 },
		};
		// The red and its pending request in one write: a crash after it cannot lose the request.
		await updateReds(this.commonDir, (reds) => {
			reds.open.push(red);
		});
		await this.dispatchFix(red, tip);
	}

	/** The reds still failing at `tip`: when they were last seen, and how. */
	private async seen(reds: Red[], tip: string, result: RunResult): Promise<void> {
		if (!reds.length) return;
		const ids = new Set(reds.map((red) => red.id));
		await updateReds(this.commonDir, (file) => {
			for (const red of file.open)
				if (ids.has(red.id)) {
					red.lastSeen = tip;
					red.output = tail(result.output, 60);
				}
		});
	}

	/** A new red is announced; its request goes out with the round's others (`flush`). */
	private async dispatchFix(red: Red, tip: string): Promise<void> {
		const since = red.culprit ? `since ${red.culprit.sha.slice(0, 10)} "${red.culprit.subject}"` : "with no culprit";
		this.announce(`RED: \`${red.command}\` fails on ${this.config.target} at ${tip.slice(0, 10)} ${since}.`);
	}

	/** Where `sha` came from: its landing, or how it reached the target without one. */
	private async culprit(sha: string): Promise<Culprit> {
		const subject = await out(this.repo, ["log", "-1", "--format=%s", sha]);
		const landing = landingOf(this.commonDir, sha);
		if (landing)
			return { sha, subject, landing: { time: landing.time, thread: landing.thread, session: landing.session, sessionFile: landing.sessionFile, worktree: landing.worktree, branch: landing.branch, after: landing.after } };
		// Moved on purpose past the guard (LAND_DIRECT): the request goes to the thread that did it.
		const direct = await directMove(this.repo, this.commonDir, sha);
		if (direct) return { sha, subject, unlanded: `${this.config.target} moved directly (LAND_DIRECT) at ${direct.time}`, landing: { time: direct.time, thread: direct.thread, session: null, sessionFile: null, worktree: this.repo, branch: null, after: sha } };
		return { sha, subject, unlanded: await this.unlanded(sha) };
	}

	/** How a commit without a landing record reached the target: the target's reflog entry that brought it. */
	private async unlanded(sha: string): Promise<string> {
		if (this.config.mode === "push") return `pushed to ${this.config.remote}/${this.config.target} without \`land\``;
		const entries = lines((await git(this.repo, ["reflog", "show", "-n", "300", "--format=%H%x09%gs", `refs/heads/${this.config.target}`], { check: false })).stdout).reverse();
		for (const entry of entries) {
			const [moved, ...said] = entry.split("\t");
			if (moved && (await isAncestor(this.repo, sha, moved))) return `${this.config.target} moved without \`land\`: "${said.join("\t")}"`;
		}
		return `reached ${this.config.target} without \`land\``;
	}

	private async culpritDiff(sha: string): Promise<string> {
		const stat = await out(this.repo, ["show", "--stat", "--format=%H %an %ad%n%s", sha]);
		const patch = (await out(this.repo, ["show", "--format=", "--first-parent", sha])).split("\n");
		const shown = patch.length > DIFF_LINES ? [...patch.slice(0, DIFF_LINES), `… ${patch.length - DIFF_LINES} more lines: git show ${sha}`] : patch;
		return `${stat}\n\n${shown.join("\n")}`;
	}

	/** Where a red comes from: its culprit and how it reached the target, or why it has none. */
	private origin(red: Red): string {
		const culprit = red.culprit;
		if (!culprit) return `With no culprit: ${red.note ?? "it already failed before the commits the verifier checked"}`;
		const by = culprit.landing;
		const how = culprit.unlanded
			? `${culprit.unlanded}${by?.thread ? `, by thread ${by.thread}` : ""}`
			: `landed ${by!.time} from branch ${by!.branch ?? "detached"}${by!.thread ? ` by thread ${by!.thread}` : ""}`;
		return `Since ${culprit.sha.slice(0, 10)} "${culprit.subject}" (${how})`;
	}

	/**
	 * The fix request for `reds`, grouped by where they come from: the fix thread's first message
	 * (`first`) or more reds for it. Bounded: one breakage can fail a command per file.
	 */
	private async fixMessage(reds: Red[], first: boolean): Promise<string> {
		const { target } = this.config;
		const causes = new Map<string, Red[]>();
		for (const red of reds) causes.set(this.origin(red), [...(causes.get(this.origin(red)) ?? []), red]);
		const what = reds.length === 1 ? `\`${reds[0]!.command}\` fails` : `${reds.length} checks fail`;
		const body = [
			first
				? `The land verifier found ${target} red: ${what}. This is ${target}'s fix thread: every red the verifier finds while one is open comes here, so nobody else works on them.`
				: `The land verifier found more of ${target} red: ${what}.`,
			`Fix it forward: commits on top of ${target} that make these commands pass, landed with \`land\` (never revert, never wait for verification). The verifier reruns every open red after each landing and closes it when it passes; one cause failing many commands needs one fix.`,
		];
		let listed = 0;
		for (const [origin, group] of causes) {
			body.push("", `${origin}${group.length > 1 ? `, ${group.length} checks` : ""}:`);
			const room = Math.max(0, MESSAGE_COMMANDS - listed);
			for (const red of group.slice(0, room)) body.push(`- \`${red.command}\``);
			listed += Math.min(room, group.length);
			if (group.length > room) body.push(`- … and ${group.length - room} more`);
		}
		if (listed < reds.length) body.push("", `Every open red, with its command and output: ${redPath(this.commonDir)}`);
		const groups = [...causes.values()];
		const outputs = [...groups.map((group) => group[0]!), ...groups.flatMap((group) => group.slice(1))].slice(0, MESSAGE_OUTPUTS);
		for (const red of outputs) body.push("", `\`${red.command}\`, failing with (end of the output):`, "```", red.output, "```");
		const culprits = [...new Set(reds.flatMap((red) => (red.culprit ? [red.culprit.sha] : [])))];
		for (const sha of culprits.slice(0, MESSAGE_DIFFS)) body.push("", `Culprit ${sha}:`, "```diff", await this.culpritDiff(sha), "```");
		if (culprits.length > MESSAGE_DIFFS) body.push("", `${culprits.length - MESSAGE_DIFFS} more culprits: ${culprits.slice(MESSAGE_DIFFS).join(", ")}`);
		return body.join("\n");
	}

	/** A note to the user: the log and a macOS notification. */
	private announce(text: string): void {
		this.log(text);
		void this.deps.dispatch.notify(`${this.config.target} ${text.startsWith("GREEN") ? "green" : "red"}`, text).catch(() => {});
	}

	/**
	 * Deliver the pending fix requests, all in one message, to the one fix thread: the thread the
	 * open reds went to. Without one (no red open, or that thread was deleted) a new thread on the fix
	 * model gets every open red. While T3 is unreachable nothing is started (that would make a second
	 * thread): the request backs off (up to an hour) and is retried for as long as its reds are open.
	 */
	async flush(): Promise<void> {
		const now = this.deps.now();
		const { open } = readReds(this.commonDir);
		const due = open.filter((red) => red.dispatch.state === "pending" && red.dispatch.nextAt <= now);
		if (!due.length) return;
		const current = fixThread(open);
		let sent: { thread: string; reds: Red[]; started: boolean } | undefined;
		const delivery = current ? await this.deps.dispatch.send(current, await this.fixMessage(due, false)) : undefined;
		if (current && delivery === "sent") sent = { thread: current, reds: due, started: false };
		else if (!current || delivery === "refused") {
			// The new thread gets every open red: the one before it (deleted) took its own along.
			const lead = current ? `(The fix thread before this one, ${current}, no longer takes messages.)\n\n` : "";
			const title = `Fix red ${this.config.target}: ${open[0]!.command}${open.length > 1 ? ` (+${open.length - 1} more)` : ""}`.slice(0, 100);
			const base = this.config.mode === "push" ? `${this.config.remote}/${this.config.target}` : this.config.target;
			const thread = await this.deps.dispatch.start(this.repo, lead + (await this.fixMessage(open, true)), title, base, this.config.verifier.fix);
			if (thread) sent = { thread, reds: open, started: true };
		}
		const ids = new Set((sent?.reds ?? due).map((red) => red.id));
		let undelivered = false;
		await updateReds(this.commonDir, (reds) => {
			for (const red of reds.open) {
				if (!ids.has(red.id)) continue;
				const d = red.dispatch;
				if (sent) Object.assign(d, { state: "sent", thread: sent.thread, at: iso(now) });
				else {
					d.attempts++;
					d.nextAt = now + backoff(d.attempts);
					undelivered ||= d.attempts === ANNOUNCE_AFTER;
				}
			}
		});
		if (sent) this.log(`fix request for ${sent.reds.length === 1 ? `\`${sent.reds[0]!.command}\`` : `${sent.reds.length} reds`} sent to ${sent.started ? "a new fix thread" : "the fix thread"} ${sent.thread}`);
		if (undelivered) this.announce(`RED without a fix thread yet: T3 did not take the request for ${due.length === 1 ? `\`${due[0]!.command}\`` : `${due.length} reds`} ${ANNOUNCE_AFTER} times; it is retried hourly while they are open.`);
	}

	/**
	 * One verification round at `tip`: the blockers, then the affected commands since the last
	 * verified commit and every open affected red's own command. Whether it got through (a failing
	 * blocker leaves the round to wait for the target to move).
	 */
	async round(tip: string): Promise<boolean> {
		const from = this.state.verified!;
		this.state.round = { target: tip, from, startedAt: iso(this.deps.now()) };
		this.culprits = [];
		this.save();
		this.roundPaths = await changedPaths(this.repo, from, tip);
		await this.checkoutAt(tip);
		for (const blocker of this.blockers()) {
			if (await this.check(blocker, "affected", from, tip)) {
				if (blocker === CONFIG) this.config = loadConfig(this.worktree);
				continue;
			}
			this.log(`round ${from.slice(0, 10)}..${tip.slice(0, 10)} blocked: ${blocker.command}`);
			this.state.blockedAt = tip;
			delete this.state.round;
			this.save();
			await this.flush();
			return false;
		}
		delete this.state.blockedAt;
		const { planned } = this.selected!;
		this.log(`round ${from.slice(0, 10)}..${tip.slice(0, 10)}: ${this.roundPaths.length} paths, ${planned.length} commands`);
		const done = new Set<string>();
		for (const p of planned) {
			const units = p.units.filter((unit) => !done.has(unit.command));
			if (!units.length) continue;
			const together = units.length === 1 ? await this.exec(units[0]!, "affected") : await this.exec({ ...units[0]!, command: p.command, path: undefined }, "affected");
			for (const unit of units) done.add(unit.command);
			if (together.exitCode === 0) for (const unit of units) await this.passed(unit.command, tip);
			else if (units.length === 1) await this.failed(units[0]!, "affected", from, tip, together);
			else for (const unit of units) await this.check(unit, "affected", from, tip);
			this.save();
		}
		const blockerKeys = new Set(this.blockers().map((unit) => unit.key));
		for (const red of readReds(this.commonDir).open)
			if (red.kind === "affected" && !blockerKeys.has(red.key) && !done.has(red.command)) {
				done.add(red.command);
				await this.check({ key: red.key, command: red.command, template: red.template, ...(red.path ? { path: red.path } : {}) }, "affected", from, tip);
			}
		this.state.verified = tip;
		delete this.state.round;
		this.save();
		await this.flush();
		return true;
	}

	/** Whether the machine has been idle long enough, or it is night (local time). */
	quiet(now: number): boolean {
		const { idleLoad, idleMinutes, nightlyHour } = this.config.verifier;
		const load = this.deps.load();
		this.state.idleSince = load < idleLoad ? (this.state.idleSince ?? now) : null;
		const idle = this.state.idleSince !== null && now - this.state.idleSince >= idleMinutes * 60_000;
		const hour = new Date(now).getHours();
		const night = (hour - nightlyHour + 24) % 24 < 5;
		return idle || night;
	}

	/** The whole-suite commands due at `tip`: the rest of the running (or a newly due) cycle, else the open full reds not checked at `tip`. */
	fullDue(tip: string, now: number): string[] {
		const { full, verifier } = this.config;
		if (!full.length) return [];
		if (!this.state.fullCycle && (!this.state.full || now - this.state.full.at >= verifier.fullEveryHours * 3_600_000)) this.state.fullCycle = { started: now, done: [], ok: true };
		if (this.state.fullCycle) return full.filter((command) => !this.state.fullCycle!.done.includes(command));
		return readReds(this.commonDir)
			.open.filter((red) => red.kind === "full" && red.lastSeen !== tip)
			.map((red) => red.command);
	}

	/** Run `commands` of the whole suite at `tip`, its requests out after each; it yields (false) whenever the target moved. */
	async fullRun(tip: string, commands: string[]): Promise<boolean> {
		this.log(`${this.state.fullCycle ? "whole suite" : "open whole-suite reds"} at ${tip.slice(0, 10)}: ${commands.length} commands`);
		this.culprits = [];
		await this.checkoutAt(tip);
		for (const command of commands) {
			let ok: boolean;
			try {
				if ((await this.target()) !== tip) throw new Yield();
				ok = await this.check({ key: command, command, template: command }, "full", this.state.full?.sha ?? null, tip);
			} catch (error) {
				if (!(error instanceof Yield)) throw error;
				this.log("the target moved: the whole suite yields to a round");
				this.save();
				return false;
			}
			const cycle = this.state.fullCycle;
			if (cycle) {
				cycle.done.push(command);
				cycle.ok &&= ok;
			}
			this.save();
			await this.flush();
		}
		const cycle = this.state.fullCycle;
		if (cycle && this.config.full.every((command) => cycle.done.includes(command))) {
			this.state.full = { sha: tip, at: this.deps.now(), ok: cycle.ok };
			delete this.state.fullCycle;
		}
		this.save();
		return true;
	}

	/** One step; what it did. */
	async tick(): Promise<"started" | "round" | "blocked" | "full" | "idle"> {
		if (this.config.mode === "local") for (const note of await recoverMoves(this.repo, this.commonDir)) this.log(note);
		await this.flush();
		const tip = await this.target();
		if (!this.state.verified) {
			// The first start: what is on the target now is the baseline; the whole suite checks it when due.
			this.state.verified = tip;
			this.save();
			this.log(`started at ${tip.slice(0, 10)} (baseline)`);
			return "started";
		}
		if (tip !== this.state.verified) {
			if (tip === this.state.blockedAt) return "blocked";
			return (await this.round(tip)) ? "round" : "blocked";
		}
		const now = this.deps.now();
		const quiet = this.quiet(now);
		this.save();
		if (!quiet) return "idle";
		const commands = this.fullDue(tip, now);
		if (!commands.length) return "idle";
		await this.fullRun(tip, commands);
		return "full";
	}
}
