// Dreaming: whether the agent had a rule when the user corrected it. Only then is the correction a
// recurrence (the agent broke a rule it read). A correction the rule's current wording did not exist
// for yet, because the rule was written in reaction to it (by an agent mid-session, a commit later
// that day) or the session ran on an older copy of the instructions, led to the rule instead.
//
//   recorded prompt  Pi records the system prompt in its transcript (collect.ts readTranscript):
//                    exactly what the agent read when the user corrected it
//   otherwise        (Antigravity, older sessions) the rule's file as it was when the session started,
//                    since the agent reads its instructions then: the file itself when unchanged
//                    since, else its last commit before then on the first-parent history of HEAD.
//                    A file outside git that changed since, or one gone, proves nothing: not had.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { instructionFile } from "./rules.ts";

export const normalize = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();

/** The file a rule id lives in (rules.ts ids), or undefined for an id of no known form. */
export function ruleFile(id: string, source: string): string | undefined {
	if (id.startsWith("rules/")) return join(source, "prompt", "rules", `${id.slice("rules/".length)}.md`);
	const colon = id.lastIndexOf(":");
	if (colon <= 0) return undefined;
	const scope = id.slice(0, colon);
	return scope === "AGENTS.md" ? join(source, "prompt", "AGENTS.md") : instructionFile(scope);
}

const tryGit = (dir: string, args: string[]): string | undefined => {
	try {
		return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
	} catch {
		return undefined;
	}
};

/** A file's content at a time (ms), or undefined when it cannot be known or the file did not exist. */
export function fileAt(file: string, at: number): string | undefined {
	// A symlink (prompt/AGENTS.md) is read and versioned where it points.
	const real = existsSync(file) ? realpathSync(file) : undefined;
	if (real && statSync(real).mtimeMs <= at) return readFileSync(real, "utf8");
	const path = real ?? file;
	const dir = dirname(path);
	if (!existsSync(dir)) return undefined;
	const commit = tryGit(dir, ["rev-list", "-1", "--first-parent", `--before=${Math.floor(at / 1000)}`, "HEAD"])?.trim();
	return commit ? tryGit(dir, ["show", `${commit}:./${basename(path)}`]) : undefined;
}

export interface SessionView {
	/** The system prompt the transcript recorded at the correction. */
	prompt?: string;
	/** When the session started (ms). */
	start: number;
}

/** Whether the session had the rule's text (whitespace and case aside) when the user corrected it. */
export function sessionHadRule(rule: { id: string; text: string }, session: SessionView, source: string): boolean {
	const text = normalize(rule.text);
	if (session.prompt !== undefined) return normalize(session.prompt).includes(text);
	const file = ruleFile(rule.id, source);
	const content = file === undefined ? undefined : fileAt(file, session.start);
	return content !== undefined && normalize(content).includes(text);
}
