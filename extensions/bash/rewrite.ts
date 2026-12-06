// Commands a guard would refuse but whose intent is clear are rewritten and run instead.
//
// 2026-12-06, 712 sessions of two projects over 48 hours: about 450 bash commands were refused
// before they ran, each a model turn (on a large context $0.05–0.20) spent writing the same command
// again in the form the refusal named. The prompt and the tool's description named every form
// before, and agents still wrote the refused one; a refusal teaches nothing the next turn keeps. Where
// the corrected form follows mechanically from the command and the agents' own retries show the
// intent (2026-12-06: 137 of 143 retries of a backgrounded `&&` chain kept its setup in the
// foreground), the tool makes the correction and runs the result:
// - chain.ts: `setup && long &` → ` ( setup && { long & } );`;
// - heredoc.ts: `tool edit - <<EOF` → block lines escaped, path lines still expanded;
// - gate.ts: `check | tail && git commit` → ` ( set -o pipefail; check | tail ) && git commit`;
// - checks.ts: a check followed by a publish on the next line → `check || exit $?`;
// - kill.ts: `pkill -f x` → `pkill -g <this session's process groups> -f x`.
// Each rewriter returns a command its own guard accepts, or nothing (the guard's refusal stands),
// and only where the result does what the command did, the refused part aside (a review of
// 81fe1b6ef5 found three that did not: a `cd` moving later commands, a `$((` from `$( (`, and an
// exit skipping a cleanup; each rewriter now checks for them).
// The result names every rewrite in one line, so the agent knows what ran and writes it so next time.

import { spawnSync } from "node:child_process";
import { clip } from "../background/jobs.ts";

/** The shell function the bash tool's record line defines to write the shell's job table (bash/index.ts `recordLine`); a rewrite that starts jobs in a subshell calls it there. */
export const RECORD_JOBS = "__pi_jobs";

/** A replacement of the text `[pos, end)` of a command. */
export interface Edit {
	pos: number;
	end: number;
	text: string;
}

/** `source` with `edits` (non-overlapping) applied. */
export function applyEdits(source: string, edits: readonly Edit[]): string {
	let out = source;
	let limit = Number.POSITIVE_INFINITY;
	for (const edit of [...edits].sort((a, b) => b.pos - a.pos || b.end - a.end)) {
		if (edit.end > limit) throw new Error(`overlapping edits at ${edit.pos}`);
		out = out.slice(0, edit.pos) + edit.text + out.slice(edit.end);
		limit = edit.pos;
	}
	return out;
}

/** A rewritten command and the line that tells the agent what changed and why. */
export interface Rewritten {
	command: string;
	note: string;
}

export type Rewriter = (source: string) => Rewritten | undefined;

/** Whether bash parses `command` (`bash -n`): a rewrite that does not is dropped. */
export const bashParses = (command: string) => spawnSync("bash", ["-n", "-c", command], { stdio: "ignore", timeout: 10_000 }).status === 0;

/** `source` after each rewriter in turn (each result must parse), and the notes of those that changed it. */
export function rewriteCommand(source: string, rewriters: readonly Rewriter[], parses: (command: string) => boolean = bashParses): { command: string; notes: string[] } {
	let command = source;
	const notes: string[] = [];
	for (const rewrite of rewriters) {
		const out = rewrite(command);
		if (!out || out.command === command || !parses(out.command)) continue;
		command = out.command;
		notes.push(out.note);
	}
	return { command, notes };
}

/** The note of a rewrite from `before` to `after` (each clipped), with what it means. */
export const rewriteNote = (before: string, after: string, why: string) => `Rewritten before it ran: \`${clip(before, 140)}\` → \`${clip(after, 160)}\`: ${why}`;

/** The text a result gets for the rewrites made to its command. */
export const rewritesText = (notes: readonly string[]) => notes.join("\n");
