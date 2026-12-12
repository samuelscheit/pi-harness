// The guard of a landing target: a `reference-transaction` hook in the repository's shared hooks
// that refuses every move of `refs/heads/<target>` that is not a landing's (move.ts sets LAND_MOVE).
// In law-formalization's shared repository agents kept committing straight onto main (reflog
// `commit:` entries after land was the rule, 06.12.2026): their commits had no landing record, so a
// red they caused named nobody. In push mode, direct commits on local main also diverge it from
// `remote/<target>`, stopping `land`'s `moveBranch` fast-forward from following. `LAND_DIRECT=1`
// lets a person move it on purpose; such a move is logged with its T3 thread (`land-direct.jsonl`),
// and the fix request of a red it caused names that thread.

import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, isAncestor, lines } from "./git.ts";

const MARK = "# pi-harness land guard";

export const guardScript = (target: string) => `#!/bin/sh
${MARK}: only \`land\` moves refs/heads/${target} (LAND_MOVE); LAND_DIRECT=1 moves it on purpose, logged.
[ "$1" = prepared ] || exit 0
[ -n "$LAND_MOVE" ] && exit 0
while read -r old new ref; do
	[ "$ref" = "refs/heads/${target}" ] || continue
	if [ -n "$LAND_DIRECT" ]; then
		printf '{"time":"%s","old":"%s","new":"%s","thread":"%s"}\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$old" "$new" "\${T3CODE_THREAD_ID:-}" >> "$(git rev-parse --git-common-dir)/land-direct.jsonl"
		continue
	fi
	echo "${target} moves only with \\\`land\\\` (the harness's land tool; without it: node ~/.pi/agent/harness/current/extensions/land/cli.ts land). Commit on a branch of your own worktree and land it; LAND_DIRECT=1 moves ${target} on purpose." >&2
	exit 1
done
exit 0
`;

const hookPath = async (repo: string) => {
	const hooks = (await git(repo, ["rev-parse", "--path-format=absolute", "--git-path", "hooks"])).stdout.trim();
	return join(hooks, "reference-transaction");
};

/** Install the guard; refuses to replace a reference-transaction hook that is not the guard. */
export async function installGuard(repo: string, target: string): Promise<string> {
	const path = await hookPath(repo);
	if (existsSync(path) && !readFileSync(path, "utf8").includes(MARK)) return `not installed: ${path} is another hook`;
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, guardScript(target));
	chmodSync(path, 0o755);
	return `guard installed: ${path}`;
}

export async function uninstallGuard(repo: string): Promise<void> {
	const path = await hookPath(repo);
	if (existsSync(path) && readFileSync(path, "utf8").includes(MARK)) unlinkSync(path);
}

/** The thread that moved the target on purpose (LAND_DIRECT) to a commit containing `sha`, if logged. */
export async function directMove(repo: string, commonDir: string, sha: string): Promise<{ time: string; thread: string } | undefined> {
	let text: string;
	try {
		text = readFileSync(join(commonDir, "land-direct.jsonl"), "utf8");
	} catch {
		return undefined;
	}
	for (const line of lines(text).reverse()) {
		try {
			const move = JSON.parse(line) as { time: string; old: string; new: string; thread: string };
			if ((await isAncestor(repo, sha, move.new)) && !(await isAncestor(repo, sha, move.old))) return move.thread ? { time: move.time, thread: move.thread } : undefined;
		} catch {}
	}
	return undefined;
}
