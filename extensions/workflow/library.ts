// Saved workflows: `<harness>/workflows/<name>.ts` (shipped with the harness, every repository) and
// `<repository>/.pi/workflows/<name>.ts` (the session's repository or worktree, the closest
// directory with `.git` at or above its cwd; a project workflow replaces a harness one of the same
// name). Each file exports `meta` (WorkflowMeta in api.d.ts) and a default function, and becomes the
// tool `<name>`. The folders are listed again on every call (before each turn, after each turn, and
// for every `workflows.*` call in a run); a file is read again only when it changed (mtime and size).
//
// A file that cannot be used is a problem named with its file, never a reason to skip the others.
// 2026-11-23: `.pi/workflows/design-rollout.ts` was rejected for the `-` in its name, the problem
// went only to a UI notification (none in t3), and the agent saw just "no saved workflow
// design-rollout": tool names may hold `-`, and problems reach the model (index.ts).

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { HARNESS_ROOT, repositoryRoot } from "../lib/repository.ts";
import { canonical, existingDir, gitRoot } from "../lib/workspace.ts";
import { compile, evaluate } from "./compile.ts";
import type { WorkflowEntry } from "./run.ts";

export const HARNESS_WORKFLOWS = join(HARNESS_ROOT, "workflows");
export const projectWorkflowsDir = (cwd: string) => join(repositoryRoot(cwd), ".pi", "workflows");

/** Tool names as the workflow files name them: what every provider accepts as a tool name. */
export const WORKFLOW_NAME = /^[A-Za-z][A-Za-z0-9_-]{1,63}$/;

export interface WorkflowMeta {
	description: string;
	parameters: Record<string, unknown> & { type: "object" };
	budget: number;
	guidelines?: string[];
	/** Input properties that say where a run works (see api.d.ts). */
	workspace?: string[];
}

/** A workflow file that cannot be used, and why. */
export interface WorkflowProblem {
	name: string;
	file: string;
	problem: string;
}

/** The usable saved workflows by name, and the files that are not. */
export interface Library {
	workflows: Map<string, SavedWorkflow>;
	problems: WorkflowProblem[];
}

export const problemText = (p: WorkflowProblem) => `${p.file}: ${p.problem}`;

export interface SavedWorkflow {
	name: string;
	file: string;
	source: string;
	meta: WorkflowMeta;
	/** Changes when the file changes, so registrations can tell. */
	version: string;
}

/** Why `meta` is invalid; undefined when valid. */
export function metaProblem(meta: unknown): string | undefined {
	if (!meta || typeof meta !== "object") return "no `export const meta = { description, parameters, budget }`";
	const m = meta as Record<string, unknown>;
	if (typeof m.description !== "string" || !m.description.trim()) return "meta.description must be a non-empty string";
	const parameters = m.parameters as Record<string, unknown> | undefined;
	if (!parameters || typeof parameters !== "object" || parameters.type !== "object") return 'meta.parameters must be a JSON Schema with type "object"';
	if (typeof m.budget !== "number" || !Number.isFinite(m.budget) || m.budget <= 0) return "meta.budget must be a positive number (USD per run)";
	if (m.guidelines !== undefined && (!Array.isArray(m.guidelines) || !m.guidelines.every((g) => typeof g === "string"))) return "meta.guidelines must be an array of strings";
	if (m.workspace !== undefined) {
		const properties = (parameters.properties ?? {}) as Record<string, unknown>;
		if (!Array.isArray(m.workspace) || !m.workspace.length || !m.workspace.every((p) => typeof p === "string" && p in properties)) return "meta.workspace must be a non-empty array of input property names from meta.parameters.properties";
	}
	return undefined;
}

const loaded = new Map<string, { version: string; result: SavedWorkflow | { problem: string } }>();

/** One workflow file, read again only when it changed. */
function loadFile(file: string, name: string): SavedWorkflow | { problem: string } {
	const stat = statSync(file);
	const version = `${stat.mtimeMs}:${stat.size}`;
	const cached = loaded.get(file);
	if (cached?.version === version) return cached.result;
	let result: SavedWorkflow | { problem: string };
	try {
		const source = readFileSync(file, "utf8");
		// The top level only declares, so evaluating it without the API globals reads `meta`.
		const { meta } = evaluate(compile(source, file), file, {});
		const problem = metaProblem(meta);
		result = problem ? { problem } : { name, file, source, meta: structuredClone(meta) as WorkflowMeta, version };
	} catch (error) {
		result = { problem: error instanceof Error ? error.message : String(error) };
	}
	loaded.set(file, { version, result });
	return result;
}

/** The saved workflows for a working directory, by name, with the files that are invalid. */
export function loadWorkflows(cwd: string, dirs = [HARNESS_WORKFLOWS, projectWorkflowsDir(cwd)]): Library {
	const workflows = new Map<string, SavedWorkflow>();
	const problems: WorkflowProblem[] = [];
	for (const dir of dirs) {
		if (!existsSync(dir)) continue;
		for (const entry of readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts")).sort()) {
			const name = entry.slice(0, -".ts".length);
			const file = join(dir, entry);
			if (!WORKFLOW_NAME.test(name) || name === "workflow") {
				problems.push({ name, file, problem: `the file name must be a tool name: a letter, then 1 to 63 letters, digits, _ or - (${WORKFLOW_NAME.source}), not "workflow"` });
				continue;
			}
			const result = loadFile(file, name);
			if ("problem" in result) problems.push({ name, file, problem: result.problem });
			else {
				// A project workflow replaces a harness one of the same name, also a broken one.
				const earlier = problems.findIndex((p) => p.name === name);
				if (earlier >= 0) problems.splice(earlier, 1);
				workflows.set(name, result);
			}
		}
	}
	return { workflows, problems };
}

/** Why `workflows.<name>` or the tool `<name>` is not there: its file's problem, else the names saved. */
export function missingWorkflow(library: Library, name: string): string {
	const problem = library.problems.find((p) => p.name === name);
	if (problem) return `saved workflow ${name} cannot be used: ${problemText(problem)}`;
	return `no saved workflow ${name}; saved: ${[...library.workflows.keys()].join(", ") || "none"}`;
}

/**
 * The directory a run of a saved workflow works in, for its input (WorkflowMeta.workspace, api.d.ts):
 * the first workspace property the input sets decides. A string is the directory itself; an array of
 * paths runs it in the git checkout (repository or worktree) that holds them all, when that is not
 * the checkout of `cwd`. Paths start from `cwd`, the session's working directory, which is the
 * default.
 */
export async function workspaceOf(meta: WorkflowMeta, input: unknown, cwd: string): Promise<string> {
	const values = (input ?? {}) as Record<string, unknown>;
	for (const key of meta.workspace ?? []) {
		const value = values[key];
		if (typeof value === "string" && value.trim()) {
			const dir = resolve(cwd, value);
			if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error(`${key}: ${dir} is not a directory`);
			return dir;
		}
		if (!Array.isArray(value) || !value.length || !value.every((v) => typeof v === "string")) continue;
		const own = await gitRoot(cwd);
		const roots = [...new Set(await Promise.all(value.map(async (path: string) => (await gitRoot(existingDir(canonical(resolve(cwd, path))))) ?? "")))];
		if (roots.length > 1) throw new Error(`the paths in ${key} lie in ${roots.length} checkouts (${roots.map((r) => r || "outside git").join(", ")}): give paths of one${meta.workspace!.length > 1 ? `, or set ${meta.workspace!.filter((k) => k !== key).join(" or ")}` : ""}`);
		return roots[0] && roots[0] !== own ? roots[0] : cwd;
	}
	return cwd;
}

/** A run of a saved workflow with `input` as runWorkflow takes it, and the directory it works in (`cwd`: the session's). */
export async function savedRun(saved: SavedWorkflow, input: Record<string, unknown>, cwd: string): Promise<{ entry: WorkflowEntry; budget: number; cwd: string }> {
	return { entry: { source: saved.source, filename: saved.file, inline: false, name: saved.name, input }, budget: saved.meta.budget, cwd: await workspaceOf(saved.meta, input, cwd) };
}
