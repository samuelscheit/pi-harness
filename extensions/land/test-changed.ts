// `test_changed`: run the repository's affected commands (affected.ts) for what this worktree changed
// since its merge base with the target, committed or not. Advisory, not a gate: a failure that is
// already open on the target (land-red.json, the verifier's) is named as known, so the agent does
// not chase someone else's red. Known means: every failure line (signature.ts) is an open red's of
// the same command or item; a new line is this change's own breakage.

import { runShell } from "../lib/process.ts";
import { affectedCommands, onDisk } from "./affected.ts";
import { type LandConfig, loadConfig } from "./config.ts";
import { checkout, git, lines, out, revParse } from "./git.ts";
import { knownRed, readReds } from "./ledger.ts";
import { signature } from "./signature.ts";

export interface CommandResult {
	command: string;
	ok: boolean;
	exitCode: number | null;
	timedOut: boolean;
	ms: number;
	/** The end of its output, when it failed. */
	tail?: string;
	/** It fails on the target too (an open red there). */
	knownRed: boolean;
}

export interface TestChanged {
	top: string;
	base: string;
	target: string;
	paths: string[];
	unmatched: string[];
	everything?: string;
	results: CommandResult[];
	/** dryRun: the commands, not run. */
	commands: string[];
}

export const tail = (text: string, count = 40) => {
	const all = text.trimEnd().split("\n");
	return (all.length > count ? [`… ${all.length - count} lines before`, ...all.slice(-count)] : all).join("\n");
};

/** The target's ref a checkout compares with: the local branch, or the remote's as last fetched. */
export const targetRef = (config: LandConfig) => (config.mode === "local" ? `refs/heads/${config.target}` : `refs/remotes/${config.remote}/${config.target}`);

/** A command with the configuration's environment and who runs it (LAND_RUNNER), prefixed so the shell exports them. */
export const withEnv = (config: LandConfig, command: string, runner: "test_changed" | "verifier") => {
	const exports = Object.entries({ ...config.env, LAND_RUNNER: runner }).map(([name, value]) => `export ${name}=${JSON.stringify(value)}; `);
	return `${exports.join("")}${command}`;
};

export async function testChanged(options: { cwd: string; dryRun?: boolean; signal?: AbortSignal; onCommand?: (command: string, index: number, count: number) => void }): Promise<TestChanged> {
	const { top, commonDir } = await checkout(options.cwd);
	const config = loadConfig(top);
	const ref = targetRef(config);
	if (!(await revParse(top, ref))) throw new Error(`${ref} does not exist`);
	const base = await out(top, ["merge-base", "HEAD", ref]);
	// The working tree against the merge base: committed, staged and unstaged changes; plus new files.
	const changed = lines(await out(top, ["diff", "--name-only", "--no-renames", base]));
	const added = lines((await git(top, ["ls-files", "--others", "--exclude-standard"])).stdout);
	const paths = [...new Set([...changed, ...added])].sort();
	const { planned, unmatched, everything } = await affectedCommands(config, paths, onDisk(top));
	const commands = planned.map((p) => p.command);
	const result: TestChanged = { top, base, target: config.target, paths, unmatched, everything, results: [], commands };
	if (options.dryRun) return result;
	for (const [i, { command, units }] of planned.entries()) {
		if (options.signal?.aborted) break;
		options.onCommand?.(command, i, commands.length);
		const started = Date.now();
		const run = await runShell(withEnv(config, command, "test_changed"), { cwd: top, signal: options.signal, timeoutMs: config.timeoutMinutes * 60_000 });
		const ok = run.exitCode === 0;
		const known = !ok && knownRed(readReds(commonDir), units.map((unit) => unit.template), signature(run.output));
		result.results.push({ command, ok, exitCode: run.exitCode, timedOut: run.timedOut, ms: Date.now() - started, knownRed: known, ...(ok ? {} : { tail: tail(run.output) }) });
	}
	return result;
}

export function describeTestChanged(result: TestChanged, dryRun = false): string {
	const head = `${result.paths.length} path(s) changed since ${result.base.slice(0, 10)} (merge base with ${result.target})`;
	const scope = result.everything ? `; ${result.everything} affects everything` : result.unmatched.length ? `; no rule covers ${result.unmatched.length}: ${result.unmatched.slice(0, 8).join(", ")}${result.unmatched.length > 8 ? " …" : ""}` : "";
	if (!result.commands.length) return `${head}${scope}. No affected command: nothing to test.`;
	if (dryRun) return `${head}${scope}. Affected commands:\n${result.commands.map((c) => `- ${c}`).join("\n")}`;
	const failed = result.results.filter((r) => !r.ok);
	const line = (r: CommandResult) => `- ${r.ok ? "pass" : r.knownRed ? "FAIL (known red on the target, not yours)" : r.timedOut ? "TIMEOUT" : "FAIL"} ${(r.ms / 1000).toFixed(1)} s: ${r.command}`;
	const own = failed.filter((r) => !r.knownRed);
	return [
		`${head}${scope}.`,
		...result.results.map(line),
		...(result.results.length < result.commands.length ? [`- not run (aborted): ${result.commands.length - result.results.length}`] : []),
		...own.map((r) => `\n## ${r.command}\n${r.tail}`),
		own.length ? "Fix these before landing." : failed.length ? "Only known reds of the target fail: land; the verifier routes them to their owners." : "All affected commands pass: land with `land`.",
	].join("\n");
}
