// The commands a set of changed paths affects, from a configuration's rules (config.ts). Shared by
// `test_changed` (an agent's own changes) and the verifier (what landed on the target).

import { dirname } from "node:path/posix";
import { shellQuote } from "../lib/process.ts";
import { globRegex, type LandConfig, matches } from "./config.ts";

export interface Affected {
	/** The commands to run, in rule order, each once. */
	commands: string[];
	/** The changed paths no rule matched (nothing runs for them). */
	unmatched: string[];
	/** A path that matched `everything`, when one did: its commands run besides the rules'. */
	everything?: string;
}

/** The commands of `rule.run` for the paths: one per distinct binding of the globs' `{name}` captures. */
function ruleCommands(rule: LandConfig["rules"][number], paths: readonly string[], hit: Set<string>): string[] {
	const groups = new Map<string, { captures: Record<string, string>; files: string[] }>();
	for (const path of paths) {
		if (matches(rule.exclude, path)) continue;
		for (const glob of rule.match) {
			const { regex, names } = globRegex(glob);
			const found = regex.exec(path);
			if (!found) continue;
			hit.add(path);
			const captures = Object.fromEntries(names.map((name, i) => [name, found[i + 1]!]));
			const key = JSON.stringify(captures);
			const group = groups.get(key) ?? { captures, files: [] };
			group.files.push(path);
			groups.set(key, group);
			break;
		}
	}
	const commands: string[] = [];
	for (const { captures, files } of groups.values())
		for (const template of rule.run) {
			commands.push(
				template.replace(/\{(\w+)\}/g, (whole, name: string) => {
					if (name === "files") return files.map(shellQuote).join(" ");
					if (name === "dirs") return [...new Set(files.map((file) => dirname(file)))].map(shellQuote).join(" ");
					// A capture another glob of the rule names but this path's glob did not: left as written.
					return name in captures ? captures[name]! : whole;
				}),
			);
		}
	return commands;
}

export function affectedCommands(config: LandConfig, paths: readonly string[]): Affected {
	const hit = new Set<string>();
	const commands = new Set<string>();
	for (const rule of config.rules) for (const command of ruleCommands(rule, paths, hit)) commands.add(command);
	const everything = config.everything && paths.find((path) => matches(config.everything!.match, path));
	if (everything) {
		for (const path of paths) if (matches(config.everything!.match, path)) hit.add(path);
		for (const command of config.everything!.run) commands.add(command);
	}
	return { commands: [...commands], unmatched: paths.filter((path) => !hit.has(path)), ...(everything ? { everything } : {}) };
}
