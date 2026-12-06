// The landing configuration of a repository: `.pi/land.json` at its top level. Every repository only
// declares this file; the landing, the affected tests and the verifier are the harness's (land.ts,
// affected.ts, verifier.ts), so a landing never runs code of the branch it lands.
//
//   {
//     "target": "main",                 // the branch landings advance
//     "mode": "local",                  // "local": compare-and-swap of refs/heads/<target>;
//                                       // "push": `git push <remote> HEAD:<target>` (server-side CAS)
//     "remote": "origin",               // push mode only
//     "env": { "CARGO_TERM_COLOR": "never" },
//     "timeoutMinutes": 20,             // one affected command, at most
//     "rules": [                        // changed path globs → commands (affected.ts)
//       { "match": ["rust/crates/{crate}/**"], "run": ["cargo test -p {crate}"] },
//       { "match": ["site/**"], "exclude": ["site/**/*.md"], "run": ["cd site && bun test {files}"] },
//       { "match": ["rust/**"], "cargo": "rust", "items": true, "run": "cd rust && cargo test {crates}" }
//     ],
//     "everything": { "match": ["Cargo.lock", "rust-toolchain.toml"], "run": ["cargo test --workspace --no-run"] },
//     "full": ["cargo test --workspace", "lake build"],   // the whole suite: verifier only
//     "fullTimeoutMinutes": 180,
//     "verifier": { "pollSeconds": 15, "idleLoad": 0.25, "idleMinutes": 20, "fullEveryHours": 24,
//                   "nightlyHour": 3, "worktree": "<path of the verifier's own checkout>",
//                   "setup": "scripts/worktree-setup.sh",      // once, when its checkout is made
//                   "prepare": "cargo xtask codegen abi",      // at each commit it checks out
//                   "fix": { "provider": "pi", "model": "anthropic/claude-opus-5-5" } }
//   }
//
// Globs are anchored at the repository root: `*` matches within one path segment, `**` any number of
// segments, `?` one character, `{a,b}` either, and `{name}` one whole or partial segment captured as
// `name` for the commands. In a command, `{files}` is the matched files that exist, `{dirs}` the
// existing folders of the matched paths, each quoted, and `{crates}` (a rule with `cargo`: the Cargo
// workspace's folder) `-p <crate>` for every crate owning a matched path and every crate depending on
// one. A rule with `"items": true` makes them the verifier's unit: a red and a pass per item, a
// failing command rerun per item; without it a rule's command is one unit, its red one per template
// (right for a package-level script given files). A capture's folder that no longer exists (a
// deleted `tools/{tool}`) skips its commands. A path matching `everything` adds its commands to the
// rules' (a lockfile change).
//
// Commands run with LAND_RUNNER=test_changed (an agent's worktree) or LAND_RUNNER=verifier, so a
// repository's script can do less for an agent (a lockfile change: build, not the whole suite).

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { git } from "./git.ts";

export const CONFIG_PATH = ".pi/land.json";

export interface Rule {
	match: string[];
	exclude: string[];
	run: string[];
	/** The Cargo workspace folder `{crates}` is computed in. */
	cargo?: string;
	/** The verifier keeps reds and passes per item of `{files}`, `{dirs}` or `{crates}`. */
	items: boolean;
}

export interface FixConfig {
	/** The T3 provider instance and model of a new fix thread. */
	provider: string;
	model: string;
}

export interface VerifierConfig {
	pollSeconds: number;
	/** The 1-minute load average per CPU below which the machine counts as idle. */
	idleLoad: number;
	/** How long the machine has to be idle before the whole suite starts. */
	idleMinutes: number;
	/** The whole suite runs at most this often (and when it is this old, at night or when idle). */
	fullEveryHours: number;
	/** The local hour (0-23) from which the whole suite may run without the machine being idle. */
	nightlyHour: number;
	/** Where fix requests go when the landing's thread cannot take them, or there is none. */
	fix: FixConfig;
	/** The verifier's own checkout; default ~/.pi/agent/land/<repo>/worktree. */
	worktree?: string;
	/** Run once in the verifier's checkout when it is made (seed caches, install dependencies). */
	setup?: string;
	/** Run in the verifier's checkout at each commit it checks out (generated files); a failure fails that commit's commands. */
	prepare?: string;
}

export interface LandConfig {
	target: string;
	mode: "local" | "push";
	remote: string;
	env: Record<string, string>;
	timeoutMinutes: number;
	rules: Rule[];
	everything?: { match: string[]; run: string[] };
	full: string[];
	fullTimeoutMinutes: number;
	verifier: VerifierConfig;
}

const strings = (value: unknown, where: string): string[] => {
	if (value === undefined) return [];
	const list = typeof value === "string" ? [value] : value;
	if (!Array.isArray(list) || list.some((item) => typeof item !== "string" || !item.trim())) throw new Error(`${CONFIG_PATH}: ${where} must be a string or a list of non-empty strings`);
	return list as string[];
};

const number = (value: unknown, fallback: number, where: string, min = 0): number => {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isFinite(value) || value < min) throw new Error(`${CONFIG_PATH}: ${where} must be a number >= ${min}`);
	return value;
};

/** The configuration from the file's JSON; throws naming the first invalid field. */
export function parseConfig(text: string): LandConfig {
	let raw: Record<string, any>;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		throw new Error(`${CONFIG_PATH} is not JSON: ${(error as Error).message}`);
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${CONFIG_PATH} must hold an object`);
	const mode = raw.mode ?? "local";
	if (mode !== "local" && mode !== "push") throw new Error(`${CONFIG_PATH}: mode must be "local" or "push"`);
	const target = raw.target ?? "main";
	if (typeof target !== "string" || !/^[\w./-]+$/.test(target) || target.startsWith("refs/")) throw new Error(`${CONFIG_PATH}: target must be a branch name such as "main"`);
	if (!Array.isArray(raw.rules ?? [])) throw new Error(`${CONFIG_PATH}: rules must be a list`);
	const rules = (raw.rules ?? []).map((rule: any, i: number) => {
		const match = strings(rule?.match, `rules[${i}].match`);
		const run = strings(rule?.run, `rules[${i}].run`);
		if (!match.length || !run.length) throw new Error(`${CONFIG_PATH}: rules[${i}] needs match and run`);
		for (const glob of match) globRegex(glob);
		const cargo = strings(rule.cargo, `rules[${i}].cargo`)[0];
		if (run.some((command) => command.includes("{crates}")) !== Boolean(cargo)) throw new Error(`${CONFIG_PATH}: rules[${i}] uses {crates} if and only if it names its Cargo workspace (cargo)`);
		if (rule.items !== undefined && typeof rule.items !== "boolean") throw new Error(`${CONFIG_PATH}: rules[${i}].items must be true or false`);
		return { match, exclude: strings(rule.exclude, `rules[${i}].exclude`), run, items: rule.items === true, ...(cargo ? { cargo } : {}) };
	});
	const everything = raw.everything === undefined ? undefined : { match: strings(raw.everything.match, "everything.match"), run: strings(raw.everything.run, "everything.run") };
	const env = raw.env ?? {};
	if (typeof env !== "object" || Array.isArray(env) || Object.values(env).some((v) => typeof v !== "string")) throw new Error(`${CONFIG_PATH}: env must map names to strings`);
	const v = raw.verifier ?? {};
	if ("notifyThread" in v) throw new Error(`${CONFIG_PATH}: verifier.notifyThread is gone: fix requests go to the landing's thread`);
	const fix = v.fix ?? {};
	return {
		target,
		mode,
		remote: typeof raw.remote === "string" ? raw.remote : "origin",
		env,
		timeoutMinutes: number(raw.timeoutMinutes, 20, "timeoutMinutes", 0.01),
		rules,
		everything,
		full: strings(raw.full, "full"),
		fullTimeoutMinutes: number(raw.fullTimeoutMinutes, 180, "fullTimeoutMinutes", 0.01),
		verifier: {
			pollSeconds: number(v.pollSeconds, 15, "verifier.pollSeconds", 1),
			idleLoad: number(v.idleLoad, 0.25, "verifier.idleLoad"),
			idleMinutes: number(v.idleMinutes, 20, "verifier.idleMinutes"),
			fullEveryHours: number(v.fullEveryHours, 24, "verifier.fullEveryHours"),
			nightlyHour: number(v.nightlyHour, 3, "verifier.nightlyHour"),
			fix: {
				provider: strings(fix.provider, "verifier.fix.provider")[0] ?? "pi",
				model: strings(fix.model, "verifier.fix.model")[0] ?? "anthropic/claude-opus-5-5",
			},
			worktree: typeof v.worktree === "string" && v.worktree ? v.worktree : undefined,
			setup: strings(v.setup, "verifier.setup")[0],
			prepare: strings(v.prepare, "verifier.prepare")[0],
		},
	};
}

/** The configuration of the checkout at `top`; throws when it has none. */
export function loadConfig(top: string): LandConfig {
	let text: string;
	try {
		text = readFileSync(join(top, CONFIG_PATH), "utf8");
	} catch {
		throw new Error(`${top} has no ${CONFIG_PATH}: this repository does not land with the harness's land tool`);
	}
	return parseConfig(text);
}

/** The configuration committed at `rev`, or undefined where it has none; throws where it is invalid. */
export async function configAt(cwd: string, rev: string): Promise<LandConfig | undefined> {
	const shown = await git(cwd, ["show", `${rev}:${CONFIG_PATH}`], { check: false });
	return shown.code === 0 ? parseConfig(shown.stdout) : undefined;
}

/** The verifier's checkout of the repository whose main checkout is `mainCheckout`. */
export const verifierWorktree = (config: LandConfig, mainCheckout: string) => config.verifier.worktree ?? join(homedir(), ".pi", "agent", "land", basename(mainCheckout), "worktree");

export interface Glob {
	regex: RegExp;
	names: string[];
}

const globCache = new Map<string, Glob>();

/** The anchored regular expression of a glob, with the names of its `{name}` captures in order. */
export function globRegex(glob: string): Glob {
	const cached = globCache.get(glob);
	if (cached) return cached;
	const names: string[] = [];
	let source = "";
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i]!;
		if (c === "*") {
			if (glob[i + 1] === "*") {
				const slash = glob[i + 2] === "/";
				// `**/` any leading directories (none too); a final `**` everything below.
				source += slash ? "(?:[^/]+/)*" : ".*";
				i += slash ? 2 : 1;
			} else source += "[^/]*";
		} else if (c === "?") source += "[^/]";
		else if (c === "{") {
			const end = glob.indexOf("}", i);
			if (end < 0) throw new Error(`${CONFIG_PATH}: unclosed { in glob ${glob}`);
			const body = glob.slice(i + 1, end);
			if (/^[A-Za-z_]\w*$/.test(body)) {
				if (ITEMS.includes(body)) throw new Error(`${CONFIG_PATH}: {${body}} is reserved, not a capture (glob ${glob})`);
				names.push(body);
				source += "([^/]+)";
			} else source += `(?:${body.split(",").map(escape).join("|")})`;
			i = end;
		} else source += escape(c);
	}
	const compiled = { regex: new RegExp(`^${source}$`), names };
	globCache.set(glob, compiled);
	return compiled;
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The placeholders that expand to a command's items. */
export const ITEMS = ["files", "dirs", "crates"];

export const matches = (globs: readonly string[], path: string) => globs.some((glob) => globRegex(glob).regex.test(path));
