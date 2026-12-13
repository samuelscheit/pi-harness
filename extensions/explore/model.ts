// Explorer model selection: chooses the explorer's model and T3 provider target from the active
// harness (`pi` or `agy`), the calling session's model, an optional per-call model override, and
// T3's live `orchestrator_capabilities` when running inside T3.

import {
	defaultLowEffortOptions,
	inferDriverKind,
	isKnownT3ProviderPrefix,
	resolveT3Target,
	T3_PROVIDER_ALIASES,
	type T3Capabilities,
	type T3ProviderCapability,
} from "../workflow/t3-providers.ts";

export type ExploreHarness = "pi" | "agy";

export interface ExplorerTarget {
	/** Model id for in-process Pi sessions or T3 child threads. */
	model: string;
	/** T3 providerInstanceId (e.g. "pi", "antigravity_yunite", "codex", "claudeAgent"). */
	providerInstanceId: string;
	/** T3 provider options (e.g. { thinking: "low" }, { thought_level: "low" }, { reasoningEffort: "low" }, { effort: "low" }). */
	t3Options: Record<string, unknown>;
}

export const ANTHROPIC_EXPLORER_MODEL = "anthropic/claude-haiku-5-5";
export const AGY_EXPLORER_MODEL = "gemini-4-hydrogen";
export const OPENAI_EXPLORER_MODEL = "gateway/gpt-6-luna";

function buildTarget(providerInstanceId: string, model: string, capabilities?: T3Capabilities): ExplorerTarget {
	const normalizedInstance = T3_PROVIDER_ALIASES[providerInstanceId.toLowerCase()] ?? providerInstanceId;
	if (capabilities) {
		const resolved = resolveT3Target({ providerInstanceId: normalizedInstance, model }, capabilities);
		const instance = resolved.target.providerInstanceId ?? normalizedInstance;
		const driverKind = resolved.provider?.driverKind ?? inferDriverKind(instance) ?? instance;
		return {
			providerInstanceId: instance,
			model: resolved.target.model ?? model,
			t3Options: defaultLowEffortOptions(driverKind, resolved.modelInfo),
		};
	}
	const driverKind = inferDriverKind(normalizedInstance) ?? normalizedInstance;
	return {
		providerInstanceId: normalizedInstance,
		model,
		t3Options: defaultLowEffortOptions(driverKind),
	};
}

function findEnabledProviderForExactModel(model: string, harness: ExploreHarness | undefined, capabilities: T3Capabilities): { provider: T3ProviderCapability; modelId: string } | undefined {
	const lower = model.toLowerCase();
	const enabled = capabilities.providers.filter((p) => p.canRunChildTask);
	const matches: { provider: T3ProviderCapability; modelId: string }[] = [];
	for (const provider of enabled) {
		const found = provider.models.find((m) => m.id === model) ?? provider.models.find((m) => m.id.toLowerCase() === lower);
		if (found) matches.push({ provider, modelId: found.id });
	}
	if (!matches.length) return undefined;
	const preferredDriver = harness === "agy" ? "antigravity" : harness === "pi" ? "pi" : undefined;
	return (
		(preferredDriver ? matches.find((m) => m.provider.driverKind.toLowerCase() === preferredDriver) : undefined) ??
		(capabilities.inheritedProviderInstanceId ? matches.find((m) => m.provider.providerInstanceId === capabilities.inheritedProviderInstanceId) : undefined) ??
		matches[0]
	);
}

/**
 * Parse an explicit model override:
 * - Pi internal provider/model: `"anthropic/claude-haiku-5-5"`, `"google-ai-ultra/gemini-4-hydrogen"`
 * - Any T3 provider/model or instance:model: `"antigravity/gemini-4-hydrogen"`, `"antigravity_yunite:gemini-4-hydrogen"`,
 *   `"agy/gemini-4-hydrogen"`, `"codex/gpt-6.2-sol"`, `"codex_minter/gpt-6.3-astra"`, `"claudeAgent/claude-haiku-5-5"`,
 *   `"pi/google-ai-ultra/gemini-4-hydrogen"`
 * - Bare model id: `"gemini-4-hydrogen"`, `"gpt-6.2-sol"` (resolved against live capabilities when available)
 */
export function parseExplorerModelOverride(spec: string, harness?: ExploreHarness, capabilities?: T3Capabilities): ExplorerTarget {
	const trimmed = spec.trim();
	if (capabilities) {
		const exact = findEnabledProviderForExactModel(trimmed, harness, capabilities);
		if (exact) {
			const modelInfo = exact.provider.models.find((m) => m.id === exact.modelId);
			return {
				providerInstanceId: exact.provider.providerInstanceId,
				model: exact.modelId,
				t3Options: defaultLowEffortOptions(exact.provider.driverKind, modelInfo),
			};
		}
	}

	const split = /^([^/:]+)[/:](.+)$/.exec(trimmed);
	if (split) {
		const prefix = split[1]!.trim();
		const rest = split[2]!.trim();
		if (prefix && rest && isKnownT3ProviderPrefix(prefix, capabilities)) {
			return buildTarget(prefix, rest, capabilities);
		}
		return buildTarget("pi", trimmed, capabilities);
	}

	if (harness === "agy" || /^gemini-/i.test(trimmed)) return buildTarget("antigravity", trimmed, capabilities);
	return buildTarget("pi", trimmed, capabilities);
}

const isAnthropicModel = (model: string) => /(?:^|\/)(?:anthropic|claude\b)/i.test(model) || /\bclaude-/i.test(model);
const isOpenAiModel = (model: string) => /(?:^|\/)(?:openai(?:-codex)?|gpt-|codex|o[134](?:-|$))/i.test(model) || /\b(?:gpt-|codex)/i.test(model);

export interface ResolveExplorerTargetInput {
	harness?: ExploreHarness;
	/** The calling agent's current model (e.g. "anthropic/claude-opus-5-5", "openai/gpt-5.4", "gemini-4-neon"). */
	callerModel?: string;
	/** Explicit model override from the tool call or test options. */
	overrideModel?: string;
	/** Live T3 provider capabilities, used to map driver/provider names to enabled instances and options. */
	capabilities?: T3Capabilities;
}

/**
 * Resolve the explorer target:
 * 1. Explicit `overrideModel` always wins.
 * 2. Harness `agy` -> Antigravity `gemini-4-hydrogen`.
 * 3. Calling model in Anthropic family -> `anthropic/claude-haiku-5-5` (Pi).
 * 4. Calling model in OpenAI family -> `gateway/gpt-6-luna` (Pi).
 * 5. Fallback -> `anthropic/claude-haiku-5-5` (Pi).
 */
export function resolveExplorerTarget({ harness, callerModel, overrideModel, capabilities }: ResolveExplorerTargetInput = {}): ExplorerTarget {
	if (overrideModel?.trim()) return parseExplorerModelOverride(overrideModel, harness, capabilities);
	if (harness === "agy") return buildTarget("antigravity", AGY_EXPLORER_MODEL, capabilities);
	if (callerModel?.trim()) {
		if (isAnthropicModel(callerModel)) return buildTarget("pi", ANTHROPIC_EXPLORER_MODEL, capabilities);
		if (isOpenAiModel(callerModel)) return buildTarget("pi", OPENAI_EXPLORER_MODEL, capabilities);
	}
	return buildTarget("pi", ANTHROPIC_EXPLORER_MODEL, capabilities);
}

/** Stable key identifying a target in the explorer pool. */
export const targetKey = (target: Pick<ExplorerTarget, "providerInstanceId" | "model">) => `${target.providerInstanceId}:${target.model}`;
