// The commands a set of changed paths affects, from a configuration's rules (config.ts). Shared by
// `test_changed` (an agent's own changes) and the verifier (what landed on the target).
//
// A command with `{files}`, `{dirs}` or `{crates}` has items, and the verifier keeps its reds and
// its passes per item, not per expanded string (review 06.12.2026, P1: `dirs.sh 'd/A' 'd/B'` and
// `dirs.sh 'd/A' 'd/C'` were two new reds without a culprit for one breakage of d/A). Each item is a
// unit: a key, and the command for that item alone. A command without items is one unit.
//
// Only existing files and folders become items (review P1: a deleted file passed to `lint {files}`
// failed forever and asked for the file back); a command left without items does not run.

import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { dirname as posixDirname } from "node:path/posix";
import { shellQuote } from "../lib/process.ts";
import { globRegex, ITEMS, type LandConfig, matches, type Rule } from "./config.ts";

export interface Unit {
	/** What reds and passes are keyed by: the command, or its template and item. */
	key: string;
	/** The command for this unit alone. */
	command: string;
	/** The file or folder the item is, relative to the top level: where it does not exist, the unit passes. */
	path?: string;
}

export interface Planned {
	/** The command for all its items at once. */
	command: string;
	units: Unit[];
}

export interface Affected {
	planned: Planned[];
	/** The changed paths no rule matched (nothing runs for them). */
	unmatched: string[];
	/** A path that matched `everything`, when one did: its commands run besides the rules'. */
	everything?: string;
}

export interface Checkout {
	/** The top level the paths are relative to. */
	top: string;
	/** Whether a path exists there (default: on disk). */
	exists(path: string): boolean;
}

const single = (command: string): Planned => ({ command, units: [{ key: command, command }] });

interface Crates {
	/** The crate owning a path (relative to the repository), by its manifest folder. */
	owner(path: string): string | undefined;
	/** The crates and every crate depending on them, transitively, sorted. */
	withDependents(names: Iterable<string>): string[];
	dir(name: string): string;
}

/** The workspace's crates from `cargo metadata` (no network, no resolution). */
async function crates(top: string, workspace: string): Promise<Crates> {
	const run = await new Promise<string>((resolve, reject) =>
		execFile("cargo", ["metadata", "--no-deps", "--format-version", "1"], { cwd: join(top, workspace), maxBuffer: 256 << 20 }, (error, stdout, stderr) =>
			error ? reject(new Error(`cargo metadata in ${workspace} failed: ${stderr || error.message}`)) : resolve(stdout),
		),
	);
	const meta = JSON.parse(run) as { packages: { name: string; manifest_path: string; dependencies: { name: string; path?: string }[] }[] };
	// cargo reports real paths (/private/var/… for /var/…).
	const root = realpathSync(top);
	const dirs = new Map(meta.packages.map((p) => [p.name, relative(root, dirname(p.manifest_path))]));
	const dependents = new Map<string, Set<string>>();
	for (const p of meta.packages)
		for (const d of p.dependencies) {
			if (!dirs.has(d.name)) continue;
			if (!dependents.has(d.name)) dependents.set(d.name, new Set());
			dependents.get(d.name)!.add(p.name);
		}
	const byDepth = [...dirs].sort((a, b) => b[1].length - a[1].length);
	return {
		owner: (path) => byDepth.find(([, dir]) => path === dir || path.startsWith(`${dir}/`))?.[0],
		withDependents(names) {
			const seen = new Set(names);
			const stack = [...seen];
			while (stack.length) for (const d of dependents.get(stack.pop()!) ?? []) if (!seen.has(d) && (seen.add(d), true)) stack.push(d);
			return [...seen].sort();
		},
		dir: (name) => dirs.get(name)!,
	};
}

/** The planned commands of one rule for the paths it matches; `hit` collects the matched paths. */
async function ruleCommands(rule: Rule, paths: readonly string[], hit: Set<string>, checkout: Checkout): Promise<Planned[]> {
	const groups = new Map<string, { captures: Record<string, string>; paths: string[] }>();
	for (const path of paths) {
		if (matches(rule.exclude, path)) continue;
		for (const glob of rule.match) {
			const { regex, names } = globRegex(glob);
			const found = regex.exec(path);
			if (!found) continue;
			hit.add(path);
			const captures = Object.fromEntries(names.map((name, i) => [name, found[i + 1]!]));
			const key = JSON.stringify(captures);
			const group = groups.get(key) ?? { captures, paths: [] };
			group.paths.push(path);
			groups.set(key, group);
			break;
		}
	}
	if (!groups.size) return [];
	const workspace = rule.cargo ? await crates(checkout.top, rule.cargo) : undefined;
	const planned: Planned[] = [];
	for (const { captures, paths: matched } of groups.values()) {
		const fill = (template: string) => template.replace(/\{(\w+)\}/g, (whole, name: string) => captures[name] ?? whole);
		const items = {
			files: () => matched.filter((path) => checkout.exists(path)).map((path) => ({ arg: shellQuote(path), path })),
			dirs: () => [...new Set(matched.map((path) => posixDirname(path)))].filter((dir) => checkout.exists(dir)).map((dir) => ({ arg: shellQuote(dir), path: dir })),
			crates: () => {
				const owners = new Set(matched.flatMap((path) => workspace!.owner(path) ?? []));
				return workspace!.withDependents(owners).map((name) => ({ arg: `-p ${name}`, path: workspace!.dir(name) }));
			},
		};
		for (const template of rule.run.map(fill)) {
			const kind = ITEMS.find((name) => template.includes(`{${name}}`)) as keyof typeof items | undefined;
			if (!kind) {
				planned.push(single(template));
				continue;
			}
			const list = items[kind]();
			if (!list.length) continue;
			const expand = (args: string[]) => template.replaceAll(`{${kind}}`, args.join(" "));
			planned.push({
				command: expand(list.map((item) => item.arg)),
				units: list.map((item) => ({ key: `${template} @ ${item.path}`, command: expand([item.arg]), path: item.path })),
			});
		}
	}
	return planned;
}

export const onDisk = (top: string): Checkout => ({ top, exists: (path) => existsSync(join(top, path)) });

export async function affectedCommands(config: LandConfig, paths: readonly string[], checkout: Checkout): Promise<Affected> {
	const hit = new Set<string>();
	const planned = new Map<string, Planned>();
	for (const rule of config.rules) for (const p of await ruleCommands(rule, paths, hit, checkout)) if (!planned.has(p.command)) planned.set(p.command, p);
	const everything = config.everything && paths.find((path) => matches(config.everything!.match, path));
	if (everything) {
		for (const path of paths) if (matches(config.everything!.match, path)) hit.add(path);
		for (const command of config.everything!.run) if (!planned.has(command)) planned.set(command, single(command));
	}
	return { planned: [...planned.values()], unmatched: paths.filter((path) => !hit.has(path)), ...(everything ? { everything } : {}) };
}
