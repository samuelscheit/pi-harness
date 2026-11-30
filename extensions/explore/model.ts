// Explorer model selection: chooses the explorer's model and T3 provider target from the active
// harness (`pi` or `agy`), the calling session's model, and an optional per-call model override.

export type ExploreHarness = "pi" | "agy";

export interface ExplorerTarget {
	/** Model id for in-process Pi sessions or T3 child threads. */
	model: string;
	/** T3 providerInstanceId (e.g. "pi" or "antigravity"). */
	providerInstanceId: string;
	/** T3 provider options (e.g. { thinking: "low" } for pi, { thought_level: "low" } for antigravity). */
	t3Options: Record<string, unknown>;
}

export const ANTHROPIC_EXPLORER_MODEL = "anthropic/claude-haiku-5-5";
export const AGY_EXPLORER_MODEL = "gemini-4-hydrogen";
export const OPENAI_EXPLORER_MODEL = "gateway/gpt-6-luna";

const piTarget = (model: string): ExplorerTarget => ({
	providerInstanceId: "pi",
	model,
	t3Options: { thinking: "low" },
});

const agyTarget = (model: string, providerInstanceId = "antigravity"): ExplorerTarget => ({
	providerInstanceId,
	model,
	t3Options: { thought_level: "low" },
});

/** Parse an explicit model override (e.g. "anthropic/claude-haiku-5-5", "antigravity/gemini-4-hydrogen", "gemini-4-hydrogen"). */
export function parseExplorerModelOverride(spec: string, harness?: ExploreHarness): ExplorerTarget {
	const trimmed = spec.trim();
	const agyPrefix = /^(antigravity(?:_[a-z0-9_-]+)?)[/:](.+)$/i.exec(trimmed);
	if (agyPrefix) return agyTarget(agyPrefix[2]!.trim(), agyPrefix[1]!);
	if (trimmed.includes("/")) return piTarget(trimmed);
	if (harness === "agy" || /^gemini-/i.test(trimmed)) return agyTarget(trimmed);
	return piTarget(trimmed);
}

const isAnthropicModel = (model: string) => /(?:^|\/)(?:anthropic|claude\b)/i.test(model) || /\bclaude-/i.test(model);
const isOpenAiModel = (model: string) => /(?:^|\/)(?:openai(?:-codex)?|gpt-|codex|o[134](?:-|$))/i.test(model) || /\b(?:gpt-|codex)/i.test(model);

export interface ResolveExplorerTargetInput {
	harness?: ExploreHarness;
	/** The calling agent's current model (e.g. "anthropic/claude-opus-5-5", "openai/gpt-5.4", "gemini-4-neon"). */
	callerModel?: string;
	/** Explicit model override from the tool call or test options. */
	overrideModel?: string;
}

/**
 * Resolve the explorer target:
 * 1. Explicit `overrideModel` always wins.
 * 2. Harness `agy` -> Antigravity `gemini-4-hydrogen`.
 * 3. Calling model in Anthropic family -> `anthropic/claude-haiku-5-5` (Pi).
 * 4. Calling model in OpenAI family -> `gateway/gpt-6-luna` (Pi).
 * 5. Fallback -> `anthropic/claude-haiku-5-5` (Pi).
 */
export function resolveExplorerTarget({ harness, callerModel, overrideModel }: ResolveExplorerTargetInput = {}): ExplorerTarget {
	if (overrideModel?.trim()) return parseExplorerModelOverride(overrideModel, harness);
	if (harness === "agy") return agyTarget(AGY_EXPLORER_MODEL);
	if (callerModel?.trim()) {
		if (isAnthropicModel(callerModel)) return piTarget(ANTHROPIC_EXPLORER_MODEL);
		if (isOpenAiModel(callerModel)) return piTarget(OPENAI_EXPLORER_MODEL);
	}
	return piTarget(ANTHROPIC_EXPLORER_MODEL);
}

/** Stable key identifying a target in the explorer pool. */
export const targetKey = (target: Pick<ExplorerTarget, "providerInstanceId" | "model">) => `${target.providerInstanceId}:${target.model}`;
