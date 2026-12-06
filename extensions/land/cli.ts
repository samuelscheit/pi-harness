#!/usr/bin/env node
// The landing system's command line, for agents without the harness's tools (Codex, Claude Code) and
// for the verifier's launchd agent. Always run it from the harness's pinned release:
//
//   node ~/.pi/agent/harness/current/extensions/land/cli.ts land [--cwd <worktree>]
//   node ~/.pi/agent/harness/current/extensions/land/cli.ts test-changed [--cwd <worktree>] [--dry-run]
//   node ~/.pi/agent/harness/current/extensions/land/cli.ts verifier install|uninstall|status|run [--once] --repo <path>
//   node ~/.pi/agent/harness/current/extensions/land/cli.ts verifier close --repo <path> <command>
//
// `verifier run` is the daemon (one per repository, a pid file in the common git dir). It exits
// between steps when the harness's `current` release changed, and launchd starts it again on the new one.

import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { cpus, homedir, loadavg } from "node:os";
import { basename, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { runShell, shellQuote } from "../lib/process.ts";
import { loadConfig } from "./config.ts";
import { t3Cli, t3Dispatcher } from "./dispatch.ts";
import { checkout, holdForLife } from "./git.ts";
import { installGuard, uninstallGuard } from "./guard.ts";
import { describeLanding, land } from "./land.ts";
import { fixThread, readReds, updateReds } from "./ledger.ts";
import { describeTestChanged, testChanged, withEnv } from "./test-changed.ts";
import { readState, Verifier } from "./verifier.ts";

const argv = process.argv.slice(2);
const flag = (name: string) => {
	const i = argv.indexOf(name);
	if (i < 0) return undefined;
	argv.splice(i, 1);
	return true;
};
const option = (name: string) => {
	const i = argv.indexOf(name);
	if (i < 0) return undefined;
	const [, value] = argv.splice(i, 2);
	return value;
};

/** Local time, as `nightlyHour` is. */
const stamp = () => {
	const d = new Date();
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};
const log = (line: string) => process.stdout.write(`${stamp()} ${line}\n`);

/** The launchd label of a repository's verifier. */
const label = (repo: string) => `dev.pi-harness.land-verifier.${basename(repo).replace(/[^\w.-]/g, "_")}`;
const plistPath = (repo: string) => join(homedir(), "Library", "LaunchAgents", `${label(repo)}.plist`);
const logPath = (repo: string) => join(homedir(), ".pi", "agent", "land", basename(repo), "verifier.log");
/** The harness release this file belongs to, through `current` when it is the deployed one. */
const harnessCli = () => {
	const current = join(homedir(), ".pi", "agent", "harness", "current", "extensions", "land", "cli.ts");
	try {
		if (realpathSync(current) === realpathSync(process.argv[1]!)) return current;
	} catch {}
	return realpathSync(process.argv[1]!);
};

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function plist(repo: string, node: string, cli: string, env: Record<string, string>): string {
	const args = [node, cli, "verifier", "run", "--repo", repo].map((a) => `\t\t<string>${xml(a)}</string>`).join("\n");
	const vars = Object.entries(env)
		.map(([k, v]) => `\t\t<key>${xml(k)}</key>\n\t\t<string>${xml(v)}</string>`)
		.join("\n");
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${xml(label(repo))}</string>
	<key>ProgramArguments</key>
	<array>
${args}
	</array>
	<key>EnvironmentVariables</key>
	<dict>
${vars}
	</dict>
	<key>WorkingDirectory</key>
	<string>${xml(repo)}</string>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
	<key>ThrottleInterval</key>
	<integer>30</integer>
	<key>Nice</key>
	<integer>5</integer>
	<key>StandardOutPath</key>
	<string>${xml(logPath(repo))}</string>
	<key>StandardErrorPath</key>
	<string>${xml(logPath(repo))}</string>
</dict>
</plist>
`;
}

const launchctl = (...args: string[]) => {
	try {
		return execFileSync("launchctl", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	} catch (error) {
		return `${(error as { stderr?: string }).stderr ?? error}`;
	}
};
const domain = () => `gui/${process.getuid!()}`;

async function runVerifier(repo: string, once: boolean): Promise<void> {
	const stop = new AbortController();
	for (const signal of ["SIGTERM", "SIGINT"] as const)
		process.on(signal, () => {
			log(`${signal}: stopping`);
			stop.abort();
			setTimeout(() => process.exit(0), 2_000).unref();
		});
	const verifier = new Verifier(repo, {
		run: (command, cwd, { timeoutMs, background }) => {
			const wrapped = withEnv(verifier.config, command, "verifier");
			const prioritized = background ? `exec /usr/sbin/taskpolicy -b /usr/bin/nice -n 15 bash -c ${shellQuote(wrapped)}` : wrapped;
			// A command killed because the verifier stops is no result: never a red.
			return runShell(process.platform === "darwin" ? prioritized : wrapped, { cwd, timeoutMs, signal: stop.signal }).then((result) => {
				if (result.aborted) throw new Error("stopped");
				return result;
			});
		},
		dispatch: t3Dispatcher(t3Cli(), log),
		now: () => Date.now(),
		load: () => loadavg()[0]! / cpus().length,
		log,
	});
	await verifier.init();
	// `--once` too: two verifiers in one checkout would check out over each other and write one state.
	holdForLife(join(verifier.commonDir, "land-verifier.pid"));
	const release = () => {
		try {
			return realpathSync(process.argv[1]!);
		} catch {
			return "";
		}
	};
	const started = release();
	const launchedVia = process.argv[1]!;
	log(`verifier for ${verifier.repo} (${verifier.config.mode} ${verifier.config.target}) in ${verifier.worktree}, release ${started}`);
	let failures = 0;
	while (!stop.signal.aborted) {
		let did: string;
		try {
			did = await verifier.tick();
			failures = 0;
		} catch (error) {
			if (stop.signal.aborted) break;
			failures++;
			log(`tick failed (${failures}): ${(error as Error).stack ?? error}`);
			did = "failed";
		}
		if (once) break;
		if (launchedVia !== started && release() !== started) {
			log("a new harness release is current: exiting for launchd to start it");
			process.exit(0);
		}
		if (did === "idle" || did === "blocked" || did === "failed" || did === "started") await sleep(did === "failed" ? Math.min(300_000, 5_000 * 2 ** failures) : verifier.config.verifier.pollSeconds * 1000, undefined, { signal: stop.signal }).catch(() => {});
	}
}

function status(repo: string): string {
	const common = execFileSync("git", ["-C", repo, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" }).trim();
	const state = readState(common);
	const reds = readReds(common);
	const job = launchctl("print", `${domain()}/${label(repo)}`);
	const running = /state = running/.test(job) ? `running (pid ${job.match(/pid = (\d+)/)?.[1]})` : /Could not find service/.test(job) ? "not installed" : (job.match(/state = (\w+)/)?.[1] ?? "unknown");
	return [
		`verifier ${label(repo)}: ${running}; log ${logPath(repo)}`,
		`verified ${state.verified?.slice(0, 10) ?? "nothing yet"}${state.round ? `; round to ${state.round.target.slice(0, 10)} since ${state.round.startedAt}` : ""}`,
		`whole suite: ${state.full ? `${state.full.ok ? "green" : "red"} at ${state.full.sha.slice(0, 10)}, ${new Date(state.full.at).toISOString()}` : "not run yet"}${state.fullCycle ? `; running: ${state.fullCycle.done.length} done` : ""}; flakes ${state.flakes.length}`,
		`open reds: ${reds.open.length}${reds.open.length ? `; fix thread ${fixThread(reds.open) ?? "not started yet"}` : ""}`,
		...reds.open.map((r) => {
			const d = r.dispatch;
			const where = d.state === "sent" ? `fix sent to ${d.thread}` : `fix request pending${d.attempts ? ` (${d.attempts} failed, next ${new Date(d.nextAt).toISOString()})` : ""}`;
			return `- ${r.command} (${r.kind}) since ${r.culprit?.sha.slice(0, 10) ?? "?"} ${r.culprit?.subject ?? ""}${r.culprit?.unlanded ? ` [${r.culprit.unlanded}]` : ""}; ${where}`;
		}),
		...reds.closed.slice(-5).map((r) => `closed ${r.closed?.at}: ${r.command}`),
	].join("\n");
}

async function main(): Promise<number> {
	const [command, sub] = argv;
	if (command === "land") {
		const cwd = resolve(option("--cwd") ?? process.cwd());
		const result = await land({ cwd, identity: { thread: process.env.T3CODE_THREAD_ID, session: process.env.PI_SESSION_ID ?? process.env.CODEX_THREAD_ID, sessionFile: process.env.PI_SESSION_FILE } });
		console.log(describeLanding(result));
		return result.status === "landed" || result.status === "nothing" ? 0 : 1;
	}
	if (command === "test-changed") {
		const dryRun = flag("--dry-run") ?? false;
		const cwd = resolve(option("--cwd") ?? process.cwd());
		const result = await testChanged({ cwd, dryRun, onCommand: (c, i, n) => process.stderr.write(`[${i + 1}/${n}] ${c}\n`) });
		console.log(describeTestChanged(result, dryRun));
		return result.results.some((r) => !r.ok && !r.knownRed) ? 1 : 0;
	}
	if (command === "verifier") {
		const once = flag("--once") ?? false;
		const repo = (await checkout(resolve(option("--repo") ?? process.cwd()))).mainCheckout;
		if (sub === "run") {
			await runVerifier(repo, once);
			return 0;
		}
		if (sub === "install") {
			const config = loadConfig(repo);
			if (config.mode === "local") console.log(await installGuard(repo, config.target));
			mkdirSync(join(homedir(), ".pi", "agent", "land", basename(repo)), { recursive: true });
			const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: homedir(), LANG: process.env.LANG ?? "en_US.UTF-8", T3CODE_CLI_PATH: t3Cli() };
			writeFileSync(plistPath(repo), plist(repo, process.execPath, harnessCli(), env));
			// `bootout` returns before the old job is gone, and a `bootstrap` meanwhile fails (EIO).
			launchctl("bootout", `${domain()}/${label(repo)}`);
			for (let i = 0; i < 100 && !/Could not find service/.test(launchctl("print", `${domain()}/${label(repo)}`)); i++) execFileSync("sleep", ["0.1"]);
			const out = launchctl("bootstrap", domain(), plistPath(repo));
			console.log(`${out.trim() ? `${out.trim()}\n` : ""}installed ${plistPath(repo)}\n${status(repo)}`);
			return 0;
		}
		if (sub === "uninstall") {
			launchctl("bootout", `${domain()}/${label(repo)}`);
			await uninstallGuard(repo);
			try {
				unlinkSync(plistPath(repo));
			} catch {}
			console.log(`uninstalled ${label(repo)}`);
			return 0;
		}
		if (sub === "status") {
			console.log(status(repo));
			return 0;
		}
		if (sub === "close") {
			const target = argv.slice(2).join(" ");
			const { commonDir } = await checkout(repo);
			const closed = await updateReds(commonDir, (reds) => {
				const red = reds.open.find((r) => r.command === target);
				if (!red) return false;
				red.closed = { at: new Date().toISOString(), sha: "closed by hand" };
				reds.open = reds.open.filter((r) => r !== red);
				reds.closed.push(red);
				return true;
			});
			console.log(closed ? `closed: ${target}` : `no open red is \`${target}\``);
			return closed ? 0 : 1;
		}
	}
	console.error("usage: cli.ts land [--cwd <worktree>] | test-changed [--cwd <worktree>] [--dry-run] | verifier install|uninstall|status|run [--once]|close <command> [--repo <path>]");
	return 2;
}

if (import.meta.main) process.exitCode = await main();
