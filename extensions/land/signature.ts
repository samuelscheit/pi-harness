// A failure's signature: the lines of its output that say what failed, normalised so that two runs
// of the same breakage give the same lines. Reds are told apart by it: a command that is already
// red and fails with a line its open reds do not have is a new breakage, with its own culprit
// (review 06.12.2026, P1: one open red masked every later breakage of the same command).
//
// Where the output has lines that name a failure (`FAILED`, `error:`, `✖`, `not ok`, a panic …)
// those are the signature; otherwise every line is (a script that prints only what is wrong).
// Durations, timestamps, addresses and temporary paths are blanked; count summaries are dropped.

const FAILURE = /\b(fail(ed|ure|s)?|error(\[\w+\])?|panicked|assert(ion)?|exception|traceback|not ok|abort(ed)?|segmentation fault|undefined reference|cannot find)\b|✖|✗|×|\(fail\)/i;
/** Lines that count or summarise failures: they change whenever another failure joins. */
const SUMMARY = /^(test result:|failures:\s*$|error: (test failed|could not compile|aborting due to|\d+ (previous )?errors?)|\s*(summary|ℹ|#)\b)|\b\d+ (passed|failed|tests?|errors?|warnings?)\b/i;
const NOISE: [RegExp, string][] = [
	[/\x1b\[[0-9;]*[A-Za-z]/g, ""],
	[/\b\d{4}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:?\d\d)?/g, "<time>"],
	[/\b\d+(\.\d+)?\s*(ns|µs|us|ms|s|sec|secs|seconds|m|min|minutes)\b/g, "<duration>"],
	[/\b0x[0-9a-f]+\b/gi, "<addr>"],
	[/(\/private)?\/(var\/folders|tmp)\/[^\s'":]+/g, "<tmp>"],
	[/\bpid[ =:]\d+/gi, "pid <n>"],
];

const normalise = (line: string) => NOISE.reduce((text, [pattern, by]) => text.replace(pattern, by), line).trim();

/** The signature lines of a failure's output (at most `max`), sorted and unique. */
export function signature(output: string, max = 50): string[] {
	const lines = output
		.split("\n")
		.map(normalise)
		.filter((line) => line && !SUMMARY.test(line));
	const named = lines.filter((line) => FAILURE.test(line));
	return [...new Set(named.length ? named : lines)].sort().slice(0, max);
}

/** The lines of `lines` not among `known`. */
export const newLines = (lines: readonly string[], known: readonly string[]) => {
	const have = new Set(known);
	return lines.filter((line) => !have.has(line));
};
