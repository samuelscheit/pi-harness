// The verifier: one per repository, the only place a landing is tested (after it landed). It runs as
// a launchd agent (cli.ts `verifier install`), not inside T3 or Pi: T3 server restarts (three on
// 06.12.2026) killed every background job and land run, and launchd restarts the verifier after a
// crash, a reboot or a new harness release. All it knows lives in the common git dir: its state
// (`land-verifier.json`, written after every step) and the reds with the state of their fix requests
// (`land-red.json`, one atomic write each). A restart resumes: the round in progress runs again (its
// commands are idempotent), a red already open is not opened twice, a request not yet delivered is.
//
// One tick:
// 1. Deliver pending fix requests (`flush`).
// 2. When the target moved: in the verifier's own checkout at the newest target commit (intermediate
//    commits are skipped, the coalescing), run the affected commands for the paths changed since the
//    last verified commit, and every open red once. A command with items that fails runs per item
//    (affected.ts). A failure is compared with the open reds of its unit by signature
//    (signature.ts): their lines gone closes them, a new line is a new breakage. A new breakage runs
//    once more (passing: a flake), then the first-parent range is bisected with that unit alone, the
//    culprit confirmed (it fails again, its parent passes again), mapped to its landing
//    (landings.jsonl) or to how it reached the target without one, and the red opened. At the end
//    of the round the fix requests go out: one per culprit to the thread that landed it, else one
//    new thread per red, on the configured fix model, backing off when T3 refuses. Never reverted.
// 3. Otherwise, at night or when the machine has been idle, run the whole suite once it is older
//    than `fullEveryHours` (and open reds of the whole suite on a newer commit), at background
//    priority, yielding to a round between its commands whenever the target moved.

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { affectedCommands, type Unit } from "./affected.ts";
import { CONFIG_PATH, type LandConfig, loadConfig, parseConfig, verifierWorktree } from "./config.ts";
import type { Dispatcher } from "./dispatch.ts";
import { changedPaths, checkout, git, isAncestor, lines, out, revParse } from "./git.ts";
import { type Culprit, landingOf, type Red, readJson, readReds, updateReds, writeJsonAtomic } from "./ledger.ts";
import { newLines, signature } from "./signature.ts";
import { tail, targetRef } from "./test-changed.ts";

export interface RunResult {
	exitCode: number | null;
	output: string;
	timedOut: boolean;
}

export interface VerifierDeps {
	/** Run a shell command (the configuration's environment already applied) in `cwd`. */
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
	/** Per unit key, the newest commit it passed at (the most recently passed `MAX_PASSED`). */
	passedAt: Record<string, string>;
	/** Since when the load has stayed below `idleLoad`. */
	idleSince: number | null;
	/** The last complete run of the whole suite. */
	full?: { sha: string; at: number; ok: boolean };
	/** The run of the whole suite in progress: the commands done so far (it yields to rounds). */
	fullCycle?: { started: number; done: string[]; ok: boolean };
	flakes: { command: string; sha: string; at: string }[];
	/** The last valid configuration, for when the target's becomes invalid. */
	config?: string;
}

const MAX_FLAKES = 50;
const MAX_PASSED = 5_000;
const DIFF_LINES = 300;
const CONFIG_KEY = CONFIG_PATH;
/** The pause before the next delivery attempt of a fix request: 30 s doubling up to an hour. */
const backoff = (attempts: number) => Math.min(3_600_000, 30_000 * 2 ** (attempts - 1));

export const statePath = (commonDir: string) => join(commonDir, "land-verifier.json");

export function readState(commonDir: string): VerifierState {
	const state = readJson<Partial<VerifierState>>(statePath(commonDir), {});
	return {
		verified: state.verified ?? null,
		round: state.round,
		passedAt: state.passedAt ?? {},
		idleSince: state.idleSince ?? null,
		full: state.full,
		fullCycle: state.fullCycle,
		flakes: state.flakes ?? [],
		config: state.config,
	};
}

type Predicate = (result: RunResult) => boolean;
const fails: Predicate = (result) => result.exitCode !== 0;
const iso = (ms: number) => new Date(ms).toISOString();

export class Verifier {
	repo: string;
	readonly deps: VerifierDeps;
	commonDir = "";
	worktree = "";
	config!: LandConfig;
	state!: VerifierState;
	/** `verifier.prepare`'s failure at the commit checked out, which fails every command there. */
	private unprepared: RunResult | undefined;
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
		try {
			this.config = loadConfig(mainCheckout);
		} catch (error) {
			if (!this.state.config) throw error;
			this.config = parseConfig(this.state.config);
			this.log(`the main checkout's ${CONFIG_PATH} is not usable (${(error as Error).message}); using the last valid one`);
		}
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
		this.unprepared = undefined;
		if (prepare) {
			const result = await this.deps.run(prepare, this.worktree, { timeoutMs, background: false });
			if (result.exitCode !== 0) this.unprepared = { ...result, output: `verifier.prepare \`${prepare}\` failed at ${sha.slice(0, 10)}:\n${result.output}` };
		}
	}

	/** Run one command (or one unit: where its item does not exist at this commit, it passes). */
	private async exec(unit: Pick<Unit, "command" | "path">, kind: Red["kind"]): Promise<RunResult> {
		if (unit.path && !existsSync(join(this.worktree, unit.path))) return { exitCode: 0, output: `${unit.path} does not exist here`, timedOut: false };
		if (this.unprepared) return this.unprepared;
		const minutes = kind === "full" ? this.config.fullTimeoutMinutes : this.config.timeoutMinutes;
		return this.deps.run(unit.command, this.worktree, { timeoutMs: minutes * 60_000, background: kind === "full" });
	}

	/** Whether `predicate` holds for `unit` at `sha` (checked out). */
	private async holds(unit: Unit, kind: Red["kind"], sha: string, predicate: Predicate): Promise<boolean> {
		await this.checkoutAt(sha);
		return predicate(await this.exec(unit, kind));
	}

	/**
	 * The first commit of `lower..tip` (first parent) where `predicate` holds, it holding at `tip`.
	 * Where `lower` is not known to be good it runs there first (twice: one false failure must not
	 * clear the range); holding there, the red is older than the range. The culprit is confirmed:
	 * it holds again there and not at the last good commit, else the bisection did not reproduce (a
	 * flaky command) and blames nobody (review 06.12.2026, P2).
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

	private async passed(key: string, sha: string): Promise<void> {
		delete this.state.passedAt[key];
		this.state.passedAt[key] = sha;
		const keys = Object.keys(this.state.passedAt);
		for (const old of keys.slice(0, Math.max(0, keys.length - MAX_PASSED))) delete this.state.passedAt[old];
		if (readReds(this.commonDir).open.some((r) => r.key === key)) await this.close((r) => r.key === key, sha);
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

	/** Run `unit` at `tip` (checked out) and handle its result. */
	async check(unit: Unit, kind: Red["kind"], from: string | null, tip: string): Promise<boolean> {
		const result = await this.exec(unit, kind);
		if (result.exitCode === 0) await this.passed(unit.key, tip);
		else await this.failed(unit, kind, from, tip, result);
		this.save();
		return result.exitCode === 0;
	}

	/**
	 * `unit` failed at `tip`. Against its open reds: those whose lines are gone close; lines no open
	 * red has are a new breakage, bisected on their own. Without open reds the whole failure is new.
	 * What changes is confirmed by a second run first.
	 */
	private async failed(unit: Unit, kind: Red["kind"], from: string | null, tip: string, first: RunResult): Promise<void> {
		const lines1 = signature(first.output);
		const open = readReds(this.commonDir).open.filter((red) => red.key === unit.key);
		const signed = open.filter((red) => red.signature.length);
		const changed = !open.length || newLines(lines1, open.flatMap((red) => red.signature)).length > 0 || signed.some((red) => !red.signature.some((line) => lines1.includes(line)));
		let output = first.output;
		let stable = lines1;
		let seen = new Set(lines1);
		if (changed) {
			const second = await this.exec(unit, kind);
			if (second.exitCode === 0) {
				this.log(`flake: ${unit.command} failed once at ${tip.slice(0, 10)} and passed on the rerun`);
				this.state.flakes = [...this.state.flakes, { command: unit.command, sha: tip, at: iso(this.deps.now()) }].slice(-MAX_FLAKES);
				await this.passed(unit.key, tip);
				return;
			}
			const lines2 = signature(second.output);
			output = second.output;
			stable = lines1.filter((line) => lines2.includes(line));
			if (!stable.length) stable = lines2;
			seen = new Set([...lines1, ...lines2]);
		}
		const outputTail = tail(first.timedOut ? `${output}\n(timed out)` : output, 60);
		// Open reds whose lines this failure no longer shows (in either run) are fixed.
		const gone = signed.filter((red) => !red.signature.some((line) => seen.has(line)));
		if (gone.length) await this.close((red) => gone.some((g) => g.id === red.id), tip);
		const still = open.filter((red) => !gone.includes(red));
		await updateReds(this.commonDir, (reds) => {
			for (const red of reds.open)
				if (still.some((s) => s.id === red.id)) {
					red.lastSeen = tip;
					red.output = outputTail;
					if (!red.signature.length) red.signature = stable; // a red of the first format adopts its lines
				}
		});
		const known = still.flatMap((red) => (red.signature.length ? red.signature : stable));
		const fresh = newLines(stable, known);
		if (!fresh.length) return;
		// A new breakage: bisect it alone. With open reds, from where they last failed without it.
		let lower: string | null;
		let lowerGood: boolean;
		let predicate: Predicate;
		if (still.length) {
			const latest = still.map((red) => red.lastSeen).find((sha) => sha !== tip) ?? null;
			lower = latest;
			lowerGood = true;
			predicate = (result) => fails(result) && signature(result.output).some((line) => fresh.includes(line));
		} else {
			const passedAt = this.state.passedAt[unit.key];
			const knownGood = passedAt !== undefined && passedAt !== tip && (await isAncestor(this.repo, passedAt, tip));
			lower = knownGood ? passedAt : from;
			lowerGood = knownGood;
			predicate = fails;
		}
		const found = lower && lower !== tip ? await this.bisect(unit, kind, lower, tip, lowerGood, predicate) : { culprit: null, lastGood: null };
		const red: Red = {
			id: randomUUID(),
			key: unit.key,
			command: unit.command,
			...(unit.path ? { path: unit.path } : {}),
			kind,
			signature: fresh,
			since: iso(this.deps.now()),
			seenAt: tip,
			lastSeen: tip,
			culprit: found.culprit ? await this.culprit(found.culprit) : null,
			lastGood: found.lastGood,
			output: outputTail,
			...("note" in found && found.note ? { note: found.note } : {}),
			dispatch: { state: "pending", attempts: 0, nextAt: 0 },
		};
		// The red and its pending request in one write: a crash after it cannot lose the request.
		await updateReds(this.commonDir, (reds) => {
			reds.open.push(red);
		});
		await this.dispatchFix(red, tip);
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

	/** The fix request for reds of one culprit (or one red without a landed culprit). */
	private async fixMessage(reds: Red[]): Promise<string> {
		const { target } = this.config;
		const culprit = reds[0]!.culprit;
		const by = culprit?.landing;
		const origin = !culprit
			? `with no culprit: ${reds[0]!.note ?? "it already failed before the commits the verifier checked"}`
			: `since ${culprit.sha.slice(0, 10)} "${culprit.subject}"${by ? `, which your landing brought (${by.time}, branch ${by.branch ?? "detached"})` : ` (${culprit.unlanded})`}`;
		return [
			`The land verifier found ${target} red ${origin}: ${reds.length === 1 ? `\`${reds[0]!.command}\` fails` : `${reds.length} checks fail`} at ${reds[0]!.lastSeen.slice(0, 10)}.`,
			`Fix it forward: a new commit on top of ${target} that makes ${reds.length === 1 ? "this command" : "these commands"} pass, landed with \`land\` (never revert, never wait for verification). The verifier reruns ${reds.length === 1 ? "it" : "them"} after every landing and closes each red when it passes.`,
			...reds.flatMap((red) => ["", `\`${red.command}\`, failing with (end of the output):`, "```", red.output, "```"]),
			...(culprit ? ["", `Culprit ${culprit.sha}:`, "```diff", await this.culpritDiff(culprit.sha), "```"] : []),
		].join("\n");
	}

	/** A note to the user: the log and a macOS notification. */
	private announce(text: string): void {
		this.log(text);
		void this.deps.dispatch.notify(`${this.config.target} ${text.startsWith("GREEN") ? "green" : "red"}`, text).catch(() => {});
	}

	/**
	 * Deliver the pending fix requests: one per culprit to the thread that landed it; where it cannot
	 * take it, or there is none (no culprit, a culprit that did not come through `land`), one new
	 * thread per red on the fix model. What T3 refuses backs off and is given up after `maxAttempts`.
	 */
	async flush(): Promise<void> {
		const now = this.deps.now();
		const due = readReds(this.commonDir).open.filter((red) => red.dispatch.state === "pending" && red.dispatch.nextAt <= now);
		const groups = new Map<string, Red[]>();
		for (const red of due) {
			const thread = red.culprit?.landing?.thread;
			const key = thread ? `${thread}\t${red.culprit!.sha}` : red.id;
			groups.set(key, [...(groups.get(key) ?? []), red]);
		}
		const { fix } = this.config.verifier;
		for (const group of groups.values()) {
			const message = await this.fixMessage(group);
			const landingThread = group[0]!.culprit?.landing?.thread;
			let sent: { thread: string; via: "landing-thread" | "new-thread" } | undefined;
			if (landingThread && (await this.deps.dispatch.send(landingThread, message))) sent = { thread: landingThread, via: "landing-thread" };
			else {
				const lead = landingThread ? `(The thread that landed the culprit, ${landingThread}, could not take this request.)\n\n` : "";
				const title = `Fix red ${this.config.target}: ${group.map((red) => red.command).join(", ")}`.slice(0, 100);
				const base = this.config.mode === "push" ? `${this.config.remote}/${this.config.target}` : this.config.target;
				const thread = await this.deps.dispatch.start(this.repo, lead + message, title, base, fix);
				if (thread) sent = { thread, via: "new-thread" };
			}
			const ids = new Set(group.map((red) => red.id));
			const gaveUp: Red[] = [];
			await updateReds(this.commonDir, (reds) => {
				for (const red of reds.open) {
					if (!ids.has(red.id)) continue;
					const d = red.dispatch;
					if (sent) Object.assign(d, { state: "sent", thread: sent.thread, via: sent.via, at: iso(now) });
					else {
						d.attempts++;
						d.nextAt = now + backoff(d.attempts);
						d.lastError = "T3 could not take the request (see the verifier's log)";
						if (d.attempts >= fix.maxAttempts) {
							d.state = "gave-up";
							gaveUp.push(red);
						}
					}
				}
			});
			if (sent) this.log(`fix request for ${group.map((red) => `\`${red.command}\``).join(", ")} sent to ${sent.via === "landing-thread" ? "the landing's thread" : "a new thread"} ${sent.thread}`);
			for (const red of gaveUp) this.announce(`RED without a fix thread: T3 refused the request for \`${red.command}\` ${fix.maxAttempts} times; the red stays open (\`verifier status\`).`);
		}
	}

	/** The target's configuration at the checked-out `tip`; an invalid one keeps the last valid and opens a red of the configuration. */
	private async loadConfigAt(tip: string, from: string): Promise<void> {
		try {
			this.config = loadConfig(this.worktree);
			this.state.config = JSON.stringify(this.config);
			if (readReds(this.commonDir).open.some((red) => red.key === CONFIG_KEY)) await this.close((red) => red.key === CONFIG_KEY, tip);
		} catch (error) {
			if (readReds(this.commonDir).open.some((red) => red.key === CONFIG_KEY)) return;
			const changed = (await out(this.repo, ["log", "-1", "--format=%H", `${from}..${tip}`, "--", CONFIG_PATH])) || null;
			const red: Red = {
				id: randomUUID(),
				key: CONFIG_KEY,
				command: `parse ${CONFIG_PATH}`,
				kind: "affected",
				signature: [(error as Error).message],
				since: iso(this.deps.now()),
				seenAt: tip,
				lastSeen: tip,
				culprit: changed ? await this.culprit(changed) : null,
				lastGood: from,
				output: (error as Error).message,
				note: "the verifier runs on the last valid configuration until it is fixed",
				dispatch: { state: "pending", attempts: 0, nextAt: 0 },
			};
			await updateReds(this.commonDir, (reds) => {
				reds.open.push(red);
			});
			await this.dispatchFix(red, tip);
		}
	}

	/** One verification round at `tip`: the affected commands since the last verified commit, plus every open affected red once. */
	async round(tip: string): Promise<void> {
		const from = this.state.verified!;
		this.state.round = { target: tip, from, startedAt: iso(this.deps.now()) };
		this.culprits = [];
		this.save();
		await this.checkoutAt(tip);
		await this.loadConfigAt(tip, from);
		const paths = await changedPaths(this.repo, from, tip);
		const { planned } = await affectedCommands(this.config, paths, { top: this.worktree, exists: (path) => existsSync(join(this.worktree, path)) });
		const done = new Set<string>();
		this.log(`round ${from.slice(0, 10)}..${tip.slice(0, 10)}: ${paths.length} paths, ${planned.length} commands`);
		for (const p of planned) {
			const units = p.units.filter((unit) => !done.has(unit.key));
			if (!units.length) continue;
			const together = units.length === 1 ? await this.exec(units[0]!, "affected") : await this.exec(p, "affected");
			for (const unit of units) done.add(unit.key);
			if (together.exitCode === 0) {
				for (const unit of units) await this.passed(unit.key, tip);
				this.save();
				continue;
			}
			// One command over several items failed: which items.
			if (units.length === 1) await this.failed(units[0]!, "affected", from, tip, together);
			else for (const unit of units) await this.check(unit, "affected", from, tip);
			this.save();
		}
		for (const red of readReds(this.commonDir).open)
			if (red.kind === "affected" && red.key !== CONFIG_KEY && !done.has(red.key)) {
				done.add(red.key);
				await this.check({ key: red.key, command: red.command, path: red.path }, "affected", from, tip);
			}
		this.state.verified = tip;
		delete this.state.round;
		this.save();
		await this.flush();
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

	/** Run `commands` of the whole suite at `tip`; between commands it yields (returns false) when the target moved. */
	async fullRun(tip: string, commands: string[]): Promise<boolean> {
		this.log(`${this.state.fullCycle ? "whole suite" : "open whole-suite reds"} at ${tip.slice(0, 10)}: ${commands.length} commands`);
		this.culprits = [];
		await this.checkoutAt(tip);
		for (const command of commands) {
			if ((await this.target()) !== tip) {
				this.log("the target moved: the whole suite yields to a round");
				this.save();
				return false;
			}
			const ok = await this.check({ key: command, command }, "full", this.state.full?.sha ?? null, tip);
			const cycle = this.state.fullCycle;
			if (cycle) {
				cycle.done.push(command);
				cycle.ok &&= ok;
			}
			this.save();
		}
		const cycle = this.state.fullCycle;
		if (cycle && this.config.full.every((command) => cycle.done.includes(command))) {
			this.state.full = { sha: tip, at: this.deps.now(), ok: cycle.ok };
			delete this.state.fullCycle;
		}
		this.save();
		await this.flush();
		return true;
	}

	/** One step; what it did. */
	async tick(): Promise<"started" | "round" | "full" | "idle"> {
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
			await this.round(tip);
			return "round";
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
