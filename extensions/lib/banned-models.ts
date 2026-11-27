// Models the user banned for work (config/models.json `banned`): never chosen for a delegation, a
// workflow's llm() or delegate(), or fix_loop. The Pi model catalog still lists them (a model the
// user picks by hand stays usable); only choosing one for work is refused, with what to use instead.
//
// The checks: a delegation's `target.model` (delegation.ts delegateProblem: delegate_task as the
// model calls it, and a workflow's delegate(), fix_loop included), every model a workflow resolves
// (workflow/models.ts resolveModel: llm() and in-process children), and t3's delegate_task for any
// caller (scripts/patch-t3.ts delegate-banned-models, which runs `bannedModelId` and
// `bannedModelRefusal` as bundled, reading the same file from the current release at each call).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HARNESS_ROOT } from "./repository.ts";

export const MODELS_CONFIG = join(HARNESS_ROOT, "config", "models.json");

export interface BannedModels {
	/** Model ids, without provider: `gpt-5.6` bans `gateway/gpt-5.6`, `GPT 5.6` and `gpt-5.6-mini`. */
	ids: string[];
	/** Why, for the refusal. */
	why: string;
	/** What to use instead, for the refusal. */
	instead: string;
}

/**
 * The banned id `spec` names, or undefined. Any provider prefix ("gateway/", "openai/") is ignored,
 * case and spaces or underscores for dashes too, and a banned id also bans its variants
 * (`gpt-6-luna-high`, `gpt-5.6:latest`, `gpt-5.6@2026-01-01`) but not a longer version (`gpt-5.60`).
 * Self-contained: t3's patched bundle runs its source.
 */
export function bannedModelId(spec: string, ids: readonly string[]): string | undefined {
	const id = spec.trim().toLowerCase().split("/").pop()!.trim().replace(/[\s_]+/g, "-");
	return ids.find((banned) => {
		const b = banned.trim().toLowerCase();
		return id === b || [`${b}-`, `${b}:`, `${b}@`].some((prefix) => id.startsWith(prefix));
	});
}

/** The refusal for choosing `spec`, or undefined when it is allowed. Self-contained (see bannedModelId). */
export function bannedModelRefusal(spec: unknown, banned: BannedModels | undefined): string | undefined {
	if (typeof spec !== "string" || !banned || !Array.isArray(banned.ids)) return undefined;
	const id = bannedModelId(spec, banned.ids);
	if (id === undefined) return undefined;
	return `Model ${spec} is banned for work (${id}: ${banned.why}; config/models.json). Use ${banned.instead}.`;
}

/** config/models.json's `banned`; read at each call, so an edit applies at once. */
export function bannedModels(file = MODELS_CONFIG): BannedModels {
	return (JSON.parse(readFileSync(file, "utf8")) as { banned: BannedModels }).banned;
}

/** The refusal for a delegation's target (an object, or t3's JSON string of one), or undefined. */
export function bannedTargetRefusal(target: unknown, banned = bannedModels()): string | undefined {
	let value = target;
	if (typeof value === "string") {
		try {
			value = JSON.parse(value);
		} catch {
			return undefined;
		}
	}
	return value && typeof value === "object" ? bannedModelRefusal((value as { model?: unknown }).model, banned) : undefined;
}
