// The verifier: one per repository, the only place a landing is tested (after it landed). It runs as
// a launchd agent (cli.ts `verifier install`), not inside T3 or Pi: T3 server restarts (three on
// 06.12.2026) killed every background job and land run, and launchd restarts the verifier after a
// crash, a reboot or a new harness release. All it knows lives in the common git dir
// (`land-verifier.json`, written after every step), so a restart resumes: the round in progress runs
// again (its commands are idempotent), a red already open is not opened twice, and a message T3
// could not take waits in the outbox.
//
// One tick:
// 1. Deliver the outbox (fix requests, notes to the orchestrator).
// 2. When the target moved: in the verifier's own checkout at the newest target commit (intermediate
//    commits are skipped, the coalescing), run the affected commands for the paths changed since the
//    last verified commit, plus every open affected red (to close it). A failure runs once more (a
//    pass is a flake); a second failure bisects the first-parent range with only that command, maps
//    the culprit to its landing (landings.jsonl), opens the red (land-red.json) and sends the failure
//    and the culprit's diff to the thread that landed it, or a new thread where it cannot receive.
//    Red is fixed forward, never reverted. A red closes when its command passes on the target.
// 3. Otherwise, at night or when the machine has been idle, run the whole suite once it is older
//    than `fullEveryHours` (and open reds of the whole suite on a newer commit), at background
//    priority; its reds are handled as above.

import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { affectedCommands } from "./affected.ts";
import { type LandConfig, loadConfig, verifierWorktree } from "./config.ts";
import type { Dispatcher } from "./dispatch.ts";
import { changedPaths, checkout, git, isAncestor, lines, out, revParse } from "./git.ts";
import { type Culprit, landingOf, type Red, readJson, readReds, updateReds, writeJsonAtomic } from "./ledger.ts";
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

export type Outgoing =
	| { kind: "fix"; command: string; thread: string | null; project: string; title: string; base: string; message: string; attempts: number }
	| { kind: "note"; thread: string; text: string; attempts: number };

export interface VerifierState {
	/** The newest target commit whose round ended. */
	verified: string | null;
	/** The round in progress (a restart runs it again). */
	round?: { target: string; from: string; startedAt: string };
	/** Per command, the newest commit it passed at. */
	passedAt: Record<string, string>;
	/** Since when the load has stayed below `idleLoad`. */
	idleSince: number | null;
	/** The last run of the whole suite. */
	full?: { sha: string; at: number; ok: boolean };
	outbox: Outgoing[];
	flakes: { command: string; sha: string; at: string }[];
}

const MAX_FLAKES = 50;
/** A note to the orchestrator T3 keeps refusing is dropped after this many tries. */
const MAX_NOTE_ATTEMPTS = 30;
const DIFF_LINES = 300;

export const statePath = (commonDir: string) => join(commonDir, "land-verifier.json");

export function readState(commonDir: string): VerifierState {
	const state = readJson<Partial<VerifierState>>(statePath(commonDir), {});
	return { verified: state.verified ?? null, round: state.round, passedAt: state.passedAt ?? {}, idleSince: state.idleSince ?? null, full: state.full, outbox: state.outbox ?? [], flakes: state.flakes ?? [] };
}

export class Verifier {
	repo: string;
	readonly deps: VerifierDeps;
	commonDir = "";
	worktree = "";
	config!: LandConfig;
	state!: VerifierState;

	constructor(repo: string, deps: VerifierDeps) {
		this.repo = repo;
		this.deps = deps;
	}

	async init(): Promise<void> {
		const { commonDir, mainCheckout } = await checkout(this.repo);
		this.commonDir = commonDir;
		this.repo = mainCheckout;
		this.config = loadConfig(mainCheckout);
		this.worktree = verifierWorktree(this.config, mainCheckout);
		this.state = readState(commonDir);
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

	/** `verifier.prepare`'s failure at the commit checked out, which fails every command there. */
	private unprepared: RunResult | undefined;

	/** The verifier's checkout at `sha`, made on first use (sparse like the main checkout, then `setup`), then `prepare`. */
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

	private async exec(command: string, kind: Red["kind"]): Promise<RunResult> {
		if (this.unprepared) return this.unprepared;
		const minutes = kind === "full" ? this.config.fullTimeoutMinutes : this.config.timeoutMinutes;
		return this.deps.run(command, this.worktree, { timeoutMs: minutes * 60_000, background: kind === "full" });
	}

	private async fails(command: string, kind: Red["kind"]): Promise<boolean> {
		return (await this.exec(command, kind)).exitCode !== 0;
	}

	/**
	 * The first commit of `lower..tip` (first parent) at which `command` fails, `tip` failing. Where
	 * `lower` is not known to pass it runs there first: failing there too, the red is older than the
	 * range and has no culprit.
	 */
	async bisect(command: string, kind: Red["kind"], lower: string, tip: string, lowerPassed: boolean): Promise<{ culprit: string | null; lastGood: string | null }> {
		const commits = lines(await out(this.repo, ["rev-list", "--first-parent", "--reverse", `${lower}..${tip}`]));
		try {
			if (!lowerPassed) {
				await this.checkoutAt(lower);
				if (await this.fails(command, kind)) return { culprit: null, lastGood: null };
			}
			let good = -1;
			let bad = commits.length - 1;
			while (bad - good > 1) {
				const mid = (good + bad) >> 1;
				await this.checkoutAt(commits[mid]!);
				if (await this.fails(command, kind)) bad = mid;
				else good = mid;
			}
			return { culprit: commits[bad] ?? tip, lastGood: good < 0 ? lower : commits[good]! };
		} finally {
			await this.checkoutAt(tip);
		}
	}

	private async passed(command: string, sha: string): Promise<void> {
		this.state.passedAt[command] = sha;
		if (!readReds(this.commonDir).open.some((r) => r.command === command)) return;
		const red = await updateReds(this.commonDir, (reds) => {
			const found = reds.open.find((r) => r.command === command);
			if (!found) return undefined;
			found.closed = { at: new Date(this.deps.now()).toISOString(), sha };
			reds.open = reds.open.filter((r) => r !== found);
			reds.closed.push(found);
			return found;
		});
		if (!red) return;
		this.state.outbox = this.state.outbox.filter((item) => item.kind !== "fix" || item.command !== command);
		this.announce(`GREEN again: \`${command}\` passes on ${this.config.target} at ${sha.slice(0, 10)}${red.culprit ? ` (red since ${red.culprit.sha.slice(0, 10)})` : ""}.`);
	}

	/** Run `command` at `tip` (checked out); on a confirmed failure, open its red. */
	async check(command: string, kind: Red["kind"], from: string | null, tip: string): Promise<boolean> {
		const first = await this.exec(command, kind);
		if (first.exitCode === 0) {
			await this.passed(command, tip);
			this.save();
			return true;
		}
		const second = await this.exec(command, kind);
		if (second.exitCode === 0) {
			this.log(`flake: ${command} failed once at ${tip.slice(0, 10)} and passed on the rerun`);
			this.state.flakes = [...this.state.flakes, { command, sha: tip, at: new Date(this.deps.now()).toISOString() }].slice(-MAX_FLAKES);
			await this.passed(command, tip);
			this.save();
			return true;
		}
		const output = tail(second.timedOut ? `${second.output}\n(timed out)` : second.output, 60);
		const known = await updateReds(this.commonDir, (reds) => {
			const open = reds.open.find((r) => r.command === command);
			if (open) {
				open.lastSeen = tip;
				open.output = output;
			}
			return Boolean(open);
		});
		if (known) {
			this.save();
			return false;
		}
		const passedAt = this.state.passedAt[command];
		const knownGood = passedAt !== undefined && passedAt !== tip && (await isAncestor(this.repo, passedAt, tip));
		const lower = knownGood ? passedAt : from;
		const found = lower && lower !== tip ? await this.bisect(command, kind, lower, tip, knownGood) : { culprit: null, lastGood: null };
		const culprit = found.culprit ? await this.culprit(found.culprit) : null;
		const now = new Date(this.deps.now()).toISOString();
		const red: Red = { command, kind, since: now, seenAt: tip, lastSeen: tip, culprit, lastGood: found.lastGood, output };
		await updateReds(this.commonDir, (reds) => {
			reds.open.push(red);
		});
		await this.dispatchFix(red, tip);
		this.save();
		return false;
	}

	private async culprit(sha: string): Promise<Culprit> {
		const subject = await out(this.repo, ["log", "-1", "--format=%s", sha]);
		const landing = landingOf(this.commonDir, sha);
		return {
			sha,
			subject,
			...(landing ? { landing: { time: landing.time, thread: landing.thread, session: landing.session, sessionFile: landing.sessionFile, worktree: landing.worktree, branch: landing.branch, after: landing.after } } : {}),
		};
	}

	private async culpritDiff(sha: string): Promise<string> {
		const stat = await out(this.repo, ["show", "--stat", "--format=%H %an %ad%n%s", sha]);
		const patch = (await out(this.repo, ["show", "--format=", "--first-parent", sha])).split("\n");
		const shown = patch.length > DIFF_LINES ? [...patch.slice(0, DIFF_LINES), `… ${patch.length - DIFF_LINES} more lines: git show ${sha}`] : patch;
		return `${stat}\n\n${shown.join("\n")}`;
	}

	/** Queue the fix request of a new red (to the thread that landed the culprit) and announce it. */
	private async dispatchFix(red: Red, tip: string): Promise<void> {
		const { target } = this.config;
		const by = red.culprit?.landing;
		const since = red.culprit ? `since ${red.culprit.sha.slice(0, 10)} "${red.culprit.subject}"${by ? `, which your landing brought (${by.time}, branch ${by.branch ?? "detached"})` : ""}` : "since before the verified range (no culprit found)";
		const message = [
			`The land verifier found ${target} red: \`${red.command}\` fails at ${tip.slice(0, 10)} ${since}.`,
			`Fix it forward: a new commit on top of ${target} that makes this command pass, landed with \`land\` (never revert the culprit, never wait for verification). The verifier reruns it after every landing and closes the red when it passes.`,
			"",
			"Failure (end of the output):",
			"```",
			red.output,
			"```",
			...(red.culprit ? ["", `Culprit ${red.culprit.sha}:`, "```diff", await this.culpritDiff(red.culprit.sha), "```"] : []),
		].join("\n");
		this.state.outbox.push({
			kind: "fix",
			command: red.command,
			thread: by?.thread ?? null,
			project: this.repo,
			title: `Fix red ${target}: ${red.command}`.slice(0, 100),
			base: this.config.mode === "push" ? `${this.config.remote}/${target}` : target,
			message,
			attempts: 0,
		});
		this.announce(`RED: \`${red.command}\` fails on ${target} at ${tip.slice(0, 10)} ${since}.`);
	}

	/** A note to the user and, when configured, the orchestrator's thread. */
	private announce(text: string): void {
		this.log(text);
		void this.deps.dispatch.notify(`${this.config.target} ${text.startsWith("RED") ? "red" : "green"}`, text).catch(() => {});
		if (this.config.verifier.notifyThread) this.state.outbox.push({ kind: "note", thread: this.config.verifier.notifyThread, text: `[land verifier ${this.repo}] ${text}`, attempts: 0 });
	}

	/** Send what waits in the outbox; what T3 cannot take now stays. */
	async flush(): Promise<void> {
		const open = new Set(readReds(this.commonDir).open.map((red) => red.command));
		const kept: Outgoing[] = [];
		for (const item of this.state.outbox) {
			if (item.kind === "note") {
				if (await this.deps.dispatch.send(item.thread, item.text)) continue;
				if (++item.attempts < MAX_NOTE_ATTEMPTS) kept.push(item);
				else this.log(`dropped a note T3 refused ${item.attempts} times: ${item.text.slice(0, 120)}`);
				continue;
			}
			if (!open.has(item.command)) continue;
			item.attempts++;
			let via: "landing-thread" | "new-thread" | undefined;
			let thread: string | undefined;
			if (item.thread && (await this.deps.dispatch.send(item.thread, item.message))) {
				via = "landing-thread";
				thread = item.thread;
			} else {
				const lead = item.thread ? `(The thread that landed the culprit, ${item.thread}, could not take this request.)\n\n` : "";
				thread = await this.deps.dispatch.start(item.project, lead + item.message, item.title, item.base);
				if (thread) via = "new-thread";
			}
			if (!via || !thread) {
				kept.push(item);
				continue;
			}
			const dispatched = { at: new Date(this.deps.now()).toISOString(), thread, via };
			await updateReds(this.commonDir, (reds) => {
				const red = reds.open.find((r) => r.command === item.command);
				if (red) red.dispatched = dispatched;
			});
			this.log(`fix request for \`${item.command}\` sent to ${via === "landing-thread" ? "the landing's thread" : "a new thread"} ${thread}`);
		}
		this.state.outbox = kept;
		this.save();
	}

	/** One verification round at `tip`: the affected commands since the last verified commit, plus the open affected reds. */
	async round(tip: string): Promise<void> {
		const from = this.state.verified!;
		this.state.round = { target: tip, from, startedAt: new Date(this.deps.now()).toISOString() };
		this.save();
		await this.checkoutAt(tip);
		this.config = loadConfig(this.worktree);
		const paths = await changedPaths(this.repo, from, tip);
		const { commands } = affectedCommands(this.config, paths);
		const reopen = readReds(this.commonDir).open.filter((red) => red.kind === "affected").map((red) => red.command);
		const all = [...new Set([...commands, ...reopen])];
		this.log(`round ${from.slice(0, 10)}..${tip.slice(0, 10)}: ${paths.length} paths, ${all.length} commands`);
		for (const command of all) {
			await this.check(command, "affected", from, tip);
			await this.flush();
		}
		this.state.verified = tip;
		delete this.state.round;
		this.save();
	}

	/** Whether the machine has been idle long enough, or it is night. */
	quiet(now: number): boolean {
		const { idleLoad, idleMinutes, nightlyHour } = this.config.verifier;
		const load = this.deps.load();
		this.state.idleSince = load < idleLoad ? (this.state.idleSince ?? now) : null;
		const idle = this.state.idleSince !== null && now - this.state.idleSince >= idleMinutes * 60_000;
		const hour = new Date(now).getHours();
		const night = (hour - nightlyHour + 24) % 24 < 5;
		return idle || night;
	}

	/** The whole-suite commands due at `tip`: all (`whole`) once the last full run is old, else the open full reds not checked at `tip`. */
	fullDue(tip: string, now: number): { commands: string[]; whole: boolean } {
		const { full, verifier } = this.config;
		if (!full.length) return { commands: [], whole: false };
		const last = this.state.full;
		if (!last || now - last.at >= verifier.fullEveryHours * 3_600_000) return { commands: [...full], whole: true };
		const commands = readReds(this.commonDir)
			.open.filter((red) => red.kind === "full" && red.lastSeen !== tip)
			.map((red) => red.command);
		return { commands, whole: false };
	}

	async fullRun(tip: string, commands: string[], whole: boolean): Promise<void> {
		this.log(`${whole ? "whole suite" : "open whole-suite reds"} at ${tip.slice(0, 10)}: ${commands.length} commands`);
		await this.checkoutAt(tip);
		let ok = true;
		for (const command of commands) {
			ok = (await this.check(command, "full", this.state.full?.sha ?? null, tip)) && ok;
			await this.flush();
		}
		if (whole) this.state.full = { sha: tip, at: this.deps.now(), ok };
		this.save();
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
		const { commands, whole } = this.fullDue(tip, now);
		if (!commands.length) return "idle";
		await this.fullRun(tip, commands, whole);
		return "full";
	}
}
