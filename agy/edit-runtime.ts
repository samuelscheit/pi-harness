// Per-file atomic multi-file SEARCH/REPLACE editing for Antigravity (`agy`), reusing pi-harness's
// `edit-blocks.ts` parser, `edit-match.ts` tolerant matcher & applier, and `commit.ts` own-writes tracking.
//
// Used by both `agy/bin/tool.ts` (`tool edit - <<'EOF'`) and the `edit_blocks` MCP tool.

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { changeEnds, changeStarts } from "../extensions/bash/commit.ts";
import {
	conflictLines,
	EditBlocksError,
	type FileEdits,
	formatValidationFailures,
	parseEditBlocks,
	resolvePaths,
} from "../extensions/bash/edit-blocks.ts";
import { validateFileEdits } from "../extensions/bash/edit-match.ts";
import { loadOwnWrites, pluginDataDir, saveOwnWrites } from "./state.ts";

const execFileAsync = promisify(execFile);

async function unmerged(path: string): Promise<boolean> {
	try {
		const { stdout } = await execFileAsync("git", ["ls-files", "--unmerged", "--", path], { cwd: dirname(path) });
		return stdout.trim() !== "";
	} catch {
		return false;
	}
}

async function conflictWarning(path: string, before: string): Promise<string | undefined> {
	const after = conflictLines(readFileSync(path, "utf8"));
	if (after.length === 0) return undefined;
	if (after.length <= conflictLines(before).length && !(await unmerged(path))) return undefined;
	return `${path}: changed, but it still holds git conflict markers (conflicts starting at line ${after.join(", ")}); resolve them before staging it`;
}

export interface ApplyBlocksOptions {
	cwd: string;
	conversationId?: string;
	dataDir?: string;
}

export interface ApplyBlocksResult {
	stdout: string;
	stderr: string;
	code: number;
	changed: string[];
}

const withNewline = (text: string) => (text === "" || text.endsWith("\n") ? text : `${text}\n`);

/** Validate each file's SEARCH/REPLACE blocks atomically, apply all valid files, and record own-writes. */
export async function applyEditBlocks(input: string, options: ApplyBlocksOptions): Promise<ApplyBlocksResult> {
	let parsed: FileEdits[];
	try {
		parsed = parseEditBlocks(input);
	} catch (error) {
		if (!(error instanceof EditBlocksError)) throw error;
		return { stdout: "", stderr: `tool edit: ${error.message}\n`, code: 2, changed: [] };
	}

	const paths = await resolvePaths(
		parsed.map((f) => f.path),
		options.cwd,
	);
	const validations = parsed.map((file, index) => validateFileEdits(paths[index]!, file.edits));
	const validFiles = validations.filter((v): v is Extract<typeof v, { ok: true }> => v.ok);
	const failedFiles = validations.filter((v): v is Extract<typeof v, { ok: false }> => !v.ok);

	const dataDir = options.dataDir ?? pluginDataDir();
	const ownWrites = options.conversationId ? loadOwnWrites(options.conversationId, dataDir) : undefined;
	const out: string[] = [];
	const warnings: string[] = [];
	const changed: string[] = [];

	for (const [index, file] of validFiles.entries()) {
		const callId = `edit-blocks-${randomUUID()}`;
		try {
			if (ownWrites) changeStarts(ownWrites, callId, file.path);
			writeFileSync(file.path, file.nextContent);
			if (ownWrites) changeEnds(ownWrites, callId, false);
			changed.push(file.path);
			out.push(`Successfully edited ${file.path} (${file.edits.length} block${file.edits.length === 1 ? "" : "s"}).`);
			const warning = await conflictWarning(file.path, file.before);
			if (warning) warnings.push(warning);
		} catch (error) {
			if (ownWrites) changeEnds(ownWrites, callId, true);
			if (options.conversationId && ownWrites) saveOwnWrites(options.conversationId, ownWrites, dataDir);
			const rest = validFiles.slice(index + 1).map((f) => f.path);
			const failedSuffix = failedFiles.length > 0 ? `\n${formatValidationFailures(validations.length, changed, failedFiles).trimEnd()}` : "";
			return {
				stdout: withNewline(out.join("\n")),
				stderr: `tool edit: ${file.path}: ${error instanceof Error ? error.message : String(error)}\nchanged: ${changed.join(", ") || "none"}; not attempted: ${rest.join(", ") || "none"}${failedSuffix}\n`,
				code: 1,
				changed,
			};
		}
	}

	if (options.conversationId && ownWrites) saveOwnWrites(options.conversationId, ownWrites, dataDir);
	const stderrParts: string[] = [];
	if (failedFiles.length > 0) {
		stderrParts.push(formatValidationFailures(validations.length, changed, failedFiles).trimEnd());
	}
	if (warnings.length > 0) {
		stderrParts.push(`tool edit: ${warnings.join("\n")}`);
	}
	if (stderrParts.length > 0) {
		return { stdout: withNewline(out.join("\n")), stderr: `${stderrParts.join("\n")}\n`, code: 1, changed };
	}
	return { stdout: withNewline(out.join("\n")), stderr: "", code: 0, changed };
}
