// fix_loop: hand a failing check with a clear error and a known set of files to a cheaper model in
// a child agent with a short context. Measured motivation (law-formalization, 863 Claude Code
// sessions): repair chains (failed check → … → green) cost 17% of the project, 59% of that cache
// reads of a median 379k context per turn.
//
// The workflow runs the check itself before the first and after every round, so "green" is the
// check's exit code, never the child's claim. A round is one message to the child (it may run the
// check itself in between). The `fix-loop` rule (prompt/rules/fix-loop.md) activates it.
//
// The child (delegate()) is only told `files`, so this workflow holds its own contract: a round
// counts as green only when the check passes and no file outside `files` the child changed differs
// from the start. Only the child's own changes count (`run.wrote`: its edit and write paths, files
// its bash commands changed and name; extensions/workflow/own-writes.ts): agents work in parallel in
// one working tree, and attributing the tree's diff to the child sent it 4 rounds to "undo" files
// the parent agent was editing meanwhile, which it rightly refused (2026-11-16). Out-of-scope files
// the child changed are not undone for it; it is told to undo them, and they are returned as
// `outside` while they remain. Files others changed meanwhile never reach the child and do not block
// green; they are returned as `changedByOthers`, and the diff covers only `files` and `outside`.
// Which files are inside `files` is told by changes(files), whose paths are canonical: a file given
// as /var/… or /tmp/… (macOS symlinks to /private/…) is the same file git reports.
//
// It works where `files` are (meta.workspace, extensions/workflow/library.ts workspaceOf): in `cwd`
// when given, else in the git worktree holding all `files` when that is not the session's. The
// child, the check and changes() then all see that worktree; the child is given absolute paths and
// told to run its commands there, since a t3 child works in its thread's checkout. 2026-11-23: with
// `files` in another worktree, fix_loop's child looked at the main checkout and changed nothing,
// and a second run (absolute paths) kept flagging the main checkout's changes by other agents.
//
// The check runs with `pipefail` (checkCommand): a check ending in a filter (`pytest … | tail -1`)
// otherwise exits with the filter's code, 0, so a failing check read as "already passes" before any
// round (2026-11-16).

/** The check as the workflow runs it: a pipeline fails when any of its commands fails. */
export const checkCommand = (check: string): string => `set -o pipefail\n${check}`;

export const meta: WorkflowMeta = {
	description: [
		"Make a failing check pass with a cheaper model in a fresh child agent that sees only the goal, the files, the check and its failure, not this conversation.",
		"The tool runs `check` itself before the first and after every round: green means exit code 0 and no file outside `files` changed by the child. Between checks the child reads, edits and runs commands; its own changes outside `files` are sent back to it to undo. Files others (you, other agents) change meanwhile are not the child's: they never block green and are only reported.",
		"Returns whether it is green, the rounds, the diff of the child's files, files the child changed outside `files`, files changed by someone else meanwhile, the last failure output when the check fails, and the child's summary.",
	].join(" "),
	guidelines: [
		"Use fix_loop when a test, type check, lint or build fails with a clear error and the fix is confined to files you can name: give it the check command, those files and a one-line goal, then review the returned diff instead of rereading the files.",
		"Do not use fix_loop when the failure needs a design decision, the cause is unknown across the codebase, the check takes minutes per run, or the fix needs this conversation's context that you cannot put in `context`.",
	],
	parameters: {
		type: "object",
		properties: {
			goal: { type: "string", description: "What to achieve, in one or two sentences (e.g. 'make test_parse_dates pass without changing its expectations')." },
			files: { type: "array", items: { type: "string" }, minItems: 1, description: "Files or directories the child may change, relative to `cwd` or absolute." },
			cwd: {
				type: "string",
				description:
					"The directory to work in, e.g. another git worktree: the child, the check and the change tracking run there. Default: the worktree holding all `files` when they are absolute paths in another one, else the session's working directory.",
			},
			check: { type: "string", description: "Shell command that passes with exit code 0 when the goal is reached, e.g. 'npm test -- parse.test.ts'. Keep it focused and fast. It runs with pipefail, so `… | tail -20` fails when the command before the pipe fails." },
			context: { type: "string", description: "Short hints the child needs: the suspected cause, conventions, what not to touch." },
			maxRounds: { type: "integer", minimum: 1, maximum: 20, description: "Most rounds (child turns between two checks), default 6." },
			model: { type: "string", description: "Child model as provider/id, default anthropic/claude-sonnet-5-5." },
			checkTimeoutSeconds: { type: "integer", minimum: 1, description: "Timeout of one check run, default 600." },
		},
		required: ["goal", "files", "check"],
	},
	budget: 5,
	workspace: ["cwd", "files"],
};

interface Input {
	goal: string;
	files: string[];
	/** Taken by the runner (meta.workspace): the run's `cwd`. */
	cwd?: string;
	check: string;
	context?: string;
	maxRounds?: number;
	model?: string;
	checkTimeoutSeconds?: number;
}

/** The last lines of a check's output, fenced. */
const tail = (output: string, lines: number) => {
	const all = output.trimEnd().split("\n");
	const kept = all.slice(-lines).join("\n").replaceAll("```", "``\u200b`");
	return `${all.length > lines ? `[… ${all.length - lines} earlier lines cut]\n` : ""}\`\`\`\n${kept}\n\`\`\``;
};

const exitText = (result: { exitCode: number | null; timedOut: boolean }) => (result.timedOut ? "timed out" : `exit ${result.exitCode}`);

/** A path of `files` as an absolute path in the run's directory. */
const absolute = (path: string) => {
	const trimmed = path.trim().replace(/^(\.\/)+/, "").replace(/\/+$/, "");
	return trimmed.startsWith("/") ? trimmed : !trimmed || trimmed === "." ? cwd : `${cwd}/${trimmed}`;
};

export default async function ({ goal, files, check, context, maxRounds = 6, model = "anthropic/claude-sonnet-5-5", checkTimeoutSeconds = 600 }: Input) {
	const runCheck = () => shell(checkCommand(check), { timeoutSeconds: checkTimeoutSeconds });
	let result = await runCheck();
	if (result.exitCode === 0) return { ok: true, rounds: 0, summary: "The check already passes; nothing to fix." };

	const allowed = files.map(absolute).join(", ");
	const child = delegate({
		target: { model },
		title: `fix_loop: ${goal.slice(0, 60)}`,
		role: "implementation",
		tools: ["read", "bash", "edit", "write"],
		system: [
			"You make a failing check pass in a code repository. You start without the conversation that led here; everything you need is below or in the files.",
			"",
			`Goal: ${goal}`,
			`Working directory: ${cwd}. Run every command there (\`cd ${cwd} && …\`) and use the absolute paths below.`,
			`Check: \`${check}\` (run it with bash in the working directory; exit code 0 means it passes)`,
			...(context?.trim() ? ["", `Context from the caller:\n${context.trim()}`] : []),
			"",
			`Read the failure, find its cause, change only ${allowed}, run the check, repeat until it passes. Fix the cause: do not weaken, skip or delete tests or the check, and do not commit. Changes to other files make the result fail until they are undone.`,
			"When the check passes, or you cannot make progress, stop and answer in one or two sentences: what you changed and why.",
		].join("\n"),
	});
	let message = `The check fails (${exitText(result)}):\n${tail(result.output, 200)}`;
	let rounds = 0;
	let summary = "";
	// Files the child changed in any round: one outside `files` that differs from the start is the child's to undo.
	const touched = new Set<string>();
	let outside: string[] = [];
	let others: string[] = [];
	while (rounds < maxRounds) {
		rounds++;
		log(`round ${rounds}/${maxRounds}`);
		const reply = await child.run(message);
		summary = reply.text;
		for (const path of reply.wrote) touched.add(path);
		result = await runCheck();
		const inside = new Set((await changes(files)).files);
		const changedOutside = (await changes()).files.filter((path) => !inside.has(path));
		outside = changedOutside.filter((path) => touched.has(path));
		others = changedOutside.filter((path) => !touched.has(path));
		if (result.exitCode === 0 && !outside.length) break;
		const note = outside.length ? `\nYou changed files outside ${allowed}: ${outside.map(absolute).join(", ")}. Undo those changes (put them back as they were); change only ${allowed}.` : "";
		message =
			result.exitCode === 0
				? `The check passes (round ${rounds} of ${maxRounds}), but not with only the allowed files changed.${note}`
				: `The check still fails (${exitText(result)}, round ${rounds} of ${maxRounds}):\n${tail(result.output, 200)}${note}`;
	}

	const ok = result.exitCode === 0 && !outside.length;
	const { diff } = await changes([...files, ...outside]);
	return {
		ok,
		rounds,
		...(outside.length ? { outside } : {}),
		...(others.length ? { changedByOthers: others } : {}),
		diff: diff || "No files changed.",
		...(result.exitCode === 0 ? {} : { lastCheckOutput: tail(result.output, 40) }),
		summary,
	};
}
