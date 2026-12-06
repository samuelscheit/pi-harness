// A failure's signature: the lines of its output that say what failed, normalised so that two runs
// of the same breakage, in any checkout, give the same lines. Reds are told apart by it: a command
// that is already red and fails with a line its open reds do not have is a new breakage, with its
// own culprit; a red whose lines are gone is fixed.
//
// Where the output has lines that name a failure (`FAILED`, `error:`, `✖`, `not ok`, a panic …)
// those are the signature; otherwise every line is (a script that prints only what is wrong).
// Absolute paths keep their last two segments (the verifier's checkout and an agent's worktree
// differ in front of them); blanked are line and column numbers (a landing that shifts an error's
// line does not fix it), durations, timestamps, ports, UUIDs, hex ids and addresses; count summaries
// are dropped.

const FAILURE = /\b(fail(ed|ure|s)?|error(\[\w+\])?|panicked|assert(ion)?|exception|traceback|not ok|abort(ed)?|segmentation fault|undefined reference|cannot find)\b|✖|✗|×|\(fail\)/i;
/** Lines that count or summarise failures: they change whenever another failure joins. */
const SUMMARY = /^(test result:|failures:\s*$|error: (test failed|could not compile|aborting due to|\d+ (previous )?errors?))|\b\d+ (passed|failed|tests?|errors?|warnings?)\b/i;
const NOISE: [RegExp, string][] = [
	[/\x1b\[[0-9;]*[A-Za-z]/g, ""],
	[/\b\d{4}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:?\d\d)?/g, "<time>"],
	[/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>"],
	[/\b0x[0-9a-f]+\b/gi, "<addr>"],
	[/\b[0-9a-f]{12,}\b/gi, "<id>"],
	[/(?:\/[^\s/:'"()[\]]+)+(\/[^\s/:'"()[\]]+\/[^\s/:'"()[\]]+)/g, "…$1"],
	// file:line[:column] and (line,column)
	[/(\.[A-Za-z0-9]+|\b[\w-]+):\d+(:\d+)?\b/g, "$1:<n>"],
	[/\(\d+,\s*\d+\)/g, "(<n>)"],
	[/\b(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):\d+/g, "$1:<port>"],
	[/\b(port|pid)[ =:]+\d+/gi, "$1 <n>"],
	// A thread or process id in parentheses (Rust's `thread 'x' (22162024) panicked`).
	[/\(\d+\)/g, "(<n>)"],
	[/\b\d+(\.\d+)?\s*(ns|µs|us|ms|s|sec|secs|seconds|m|min|minutes)\b/g, "<duration>"],
];

/** The signature lines of a failure's output, sorted and unique. */
export function signature(output: string): string[] {
	const lines = output
		.split("\n")
		.map((line) => NOISE.reduce((text, [pattern, by]) => text.replace(pattern, by), line).trim())
		.filter((line) => line && !SUMMARY.test(line));
	const named = lines.filter((line) => FAILURE.test(line));
	return [...new Set(named.length ? named : lines)].sort();
}

/** The lines of `lines` not among `known`. */
export const newLines = (lines: readonly string[], known: readonly string[]) => {
	const have = new Set(known);
	return lines.filter((line) => !have.has(line));
};
