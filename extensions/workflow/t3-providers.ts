// Shared T3 provider capability parsing and target resolution for `delegate_task`, workflow
// `delegate()` (`T3Child`), and `explore` (`askT3`).
//
// T3 Code can host multiple instances of a driver (e.g. `antigravity` disabled while
// `antigravity_yunite` is enabled, or `codex`, `codex_minter`, `pi`, `claudeAgent`). Resolving a
// requested target against `orchestrator_capabilities` lets callers name any driverKind, alias,
// providerInstanceId, displayName, or model without hitting `provider_unavailable` on a disabled
// default instance.

import { T3Mcp } from "../../agy/t3-mcp.ts";
import { blockText, mcpAnswer } from "../lib/t3-result.ts";

export interface T3ModelOption {
	id: string;
	values?: unknown[];
	default?: unknown;
}

export interface T3ProviderModel {
	id: string;
	label?: string;
	options?: T3ModelOption[];
}

export interface T3ProviderCapability {
	providerInstanceId: string;
	driverKind: string;
	displayName?: string;
	models: T3ProviderModel[];
	canRunChildTask: boolean;
	canRunCrossProviderChildTask: boolean;
	constraints: string[];
}

export interface T3Capabilities {
	inheritedProviderInstanceId?: string;
	inheritedModel?: string;
	providers: T3ProviderCapability[];
}

export interface T3TargetInput {
	providerInstanceId?: string;
	driverKind?: string;
	model?: string;
	options?: Record<string, unknown>;
	[key: string]: unknown;
}

export interface ResolvedT3Target {
	target: T3TargetInput;
	provider?: T3ProviderCapability;
	modelInfo?: T3ProviderModel;
}

/** Friendly aliases accepted as provider prefixes or target identifiers. */
export const T3_PROVIDER_ALIASES: Record<string, string> = {
	agy: "antigravity",
	claude: "claudeAgent",
	"claude-code": "claudeAgent",
	"claude-agent": "claudeAgent",
	claudeagent: "claudeAgent",
};

/** Known T3 driver kinds (used when live capabilities are unavailable). */
export const KNOWN_T3_DRIVERS = new Set([
	"pi",
	"antigravity",
	"codex",
	"claudeAgent",
	"cursor",
	"opencode",
	"fx",
	"kiro",
	"muse",
]);

const KNOWN_DRIVER_BY_LOWER = new Map([...KNOWN_T3_DRIVERS].map((driver) => [driver.toLowerCase(), driver]));

const EFFORT_OPTION_IDS = ["thinking", "thought_level", "reasoningEffort", "effort"] as const;

/** Normalize a driverKind or alias to its canonical T3 driverKind casing. */
export function normalizeDriverKind(name: string): string {
	const trimmed = name.trim();
	const lower = trimmed.toLowerCase();
	return T3_PROVIDER_ALIASES[lower] ?? KNOWN_DRIVER_BY_LOWER.get(lower) ?? trimmed;
}

/** Extract the driverKind implied by a static prefix such as `antigravity_yunite`, `codex_minter`, `agy`, or `pi`. */
export function inferDriverKind(prefix: string): string | undefined {
	const trimmed = prefix.trim();
	const lower = trimmed.toLowerCase();
	if (T3_PROVIDER_ALIASES[lower]) return T3_PROVIDER_ALIASES[lower];
	if (KNOWN_DRIVER_BY_LOWER.has(lower)) return KNOWN_DRIVER_BY_LOWER.get(lower);
	const base = /^([a-z0-9]+)[_-]/i.exec(trimmed)?.[1]?.toLowerCase();
	if (base && (T3_PROVIDER_ALIASES[base] || KNOWN_DRIVER_BY_LOWER.has(base))) {
		return T3_PROVIDER_ALIASES[base] ?? KNOWN_DRIVER_BY_LOWER.get(base);
	}
	return undefined;
}

/** Whether `prefix` names a T3 provider (as opposed to a Pi internal provider like `anthropic` or `google-ai-ultra`). */
export function isKnownT3ProviderPrefix(prefix: string, capabilities?: T3Capabilities): boolean {
	const trimmed = prefix.trim();
	if (!trimmed) return false;
	const lower = trimmed.toLowerCase();
	if (capabilities?.providers.some((p) => p.providerInstanceId.toLowerCase() === lower || p.driverKind.toLowerCase() === lower || p.displayName?.toLowerCase() === lower)) {
		return true;
	}
	return inferDriverKind(trimmed) !== undefined;
}

/** Parse the JSON payload returned by T3's `orchestrator_capabilities` tool. */
export function parseCapabilities(data: unknown): T3Capabilities | undefined {
	if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
	const record = data as Record<string, unknown>;
	if (!Array.isArray(record.providers)) return undefined;
	const providers: T3ProviderCapability[] = [];
	for (const raw of record.providers) {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
		const p = raw as Record<string, unknown>;
		if (typeof p.providerInstanceId !== "string" || !p.providerInstanceId.trim()) continue;
		const driverKind = typeof p.driverKind === "string" && p.driverKind.trim() ? p.driverKind.trim() : inferDriverKind(p.providerInstanceId) ?? p.providerInstanceId;
		const models: T3ProviderModel[] = Array.isArray(p.models)
			? p.models
					.filter((m): m is Record<string, unknown> => Boolean(m && typeof m === "object" && typeof (m as { id?: unknown }).id === "string"))
					.map((m) => ({
						id: String(m.id),
						...(typeof m.label === "string" ? { label: m.label } : {}),
						...(Array.isArray(m.options)
							? {
									options: m.options
										.filter((o): o is Record<string, unknown> => Boolean(o && typeof o === "object" && typeof (o as { id?: unknown }).id === "string"))
										.map((o) => ({
											id: String(o.id),
											...(Array.isArray(o.values) ? { values: o.values } : {}),
											...(o.default !== undefined ? { default: o.default } : {}),
										})),
								}
							: {}),
					}))
			: [];
		const constraints = Array.isArray(p.constraints) ? p.constraints.filter((c): c is string => typeof c === "string") : [];
		providers.push({
			providerInstanceId: p.providerInstanceId.trim(),
			driverKind,
			...(typeof p.displayName === "string" && p.displayName.trim() ? { displayName: p.displayName.trim() } : {}),
			models,
			canRunChildTask: p.canRunChildTask !== false,
			canRunCrossProviderChildTask: p.canRunCrossProviderChildTask !== false,
			constraints,
		});
	}
	return {
		...(typeof record.inheritedProviderInstanceId === "string" && record.inheritedProviderInstanceId ? { inheritedProviderInstanceId: record.inheritedProviderInstanceId } : {}),
		...(typeof record.inheritedModel === "string" && record.inheritedModel ? { inheritedModel: record.inheritedModel } : {}),
		providers,
	};
}

/** Low-effort reasoning/thinking option for an explorer running on `driverKind` / `model`. */
export function defaultLowEffortOptions(driverKind: string, model?: T3ProviderModel): Record<string, unknown> {
	if (model?.options?.length) {
		const opt = model.options.find((o) => (EFFORT_OPTION_IDS as readonly string[]).includes(o.id));
		if (opt) {
			if (!opt.values || opt.values.includes("low")) return { [opt.id]: "low" };
			if (opt.values.includes("minimal")) return { [opt.id]: "minimal" };
			return {};
		}
	}
	switch (normalizeDriverKind(driverKind).toLowerCase()) {
		case "pi":
			return { thinking: "low" };
		case "antigravity":
			return { thought_level: "low" };
		case "codex":
			return { reasoningEffort: "low" };
		case "claudeagent":
		case "fx":
			return { effort: "low" };
		default:
			return {};
	}
}

const findModel = (provider: T3ProviderCapability, model?: string): T3ProviderModel | undefined => {
	if (!model) return undefined;
	const trimmed = model.trim();
	const exact = provider.models.find((m) => m.id === trimmed);
	if (exact) return exact;
	const lower = trimmed.toLowerCase();
	return provider.models.find((m) => m.id.toLowerCase() === lower);
};

const pickBest = (candidates: readonly T3ProviderCapability[], model?: string, preferId?: string): T3ProviderCapability => {
	const scored = candidates.map((provider, index) => ({
		provider,
		index,
		hasModel: findModel(provider, model) ? 1 : 0,
		preferred: preferId && provider.providerInstanceId.toLowerCase() === preferId.toLowerCase() ? 1 : 0,
		hasAnyModels: provider.models.length > 0 ? 1 : 0,
	}));
	scored.sort((a, b) => b.hasModel - a.hasModel || b.preferred - a.preferred || b.hasAnyModels - a.hasAnyModels || a.index - b.index);
	return scored[0]!.provider;
};

const formatEnabled = (enabled: readonly T3ProviderCapability[]) =>
	enabled.length ? enabled.map((p) => `${p.providerInstanceId} (${p.driverKind})`).join(", ") : "none";

const splitProviderPrefix = (spec: string): { prefix: string; rest: string } | undefined => {
	const match = /^([^/:]+)[/:](.+)$/.exec(spec.trim());
	if (!match) return undefined;
	const prefix = match[1]!.trim();
	const rest = match[2]!.trim();
	return prefix && rest ? { prefix, rest } : undefined;
};

/**
 * Resolve a T3 `delegate_task` target against live `orchestrator_capabilities`:
 * - Maps a disabled generic driver instance (e.g. `antigravity` disabled) to an enabled sibling
 *   of the same `driverKind` (e.g. `antigravity_yunite`), preferring one that serves `model`.
 * - Resolves `driverKind`-only targets, aliases (`agy`, `claude`), and `displayName`s.
 * - Infers the provider when only `model` is given and another enabled provider serves it.
 * - Throws a clear error naming enabled providers when the requested provider is disabled with no
 *   usable alternative.
 */
export function resolveT3Target(rawTarget: T3TargetInput, capabilities: T3Capabilities | undefined): ResolvedT3Target {
	const target: T3TargetInput = { ...rawTarget };
	const requestedInstance = typeof target.providerInstanceId === "string" ? target.providerInstanceId.trim() || undefined : undefined;
	const requestedDriver = typeof target.driverKind === "string" ? target.driverKind.trim() || undefined : undefined;
	const requestedModel = typeof target.model === "string" ? target.model.trim() || undefined : undefined;

	if (!capabilities || capabilities.providers.length === 0) {
		if (requestedInstance && T3_PROVIDER_ALIASES[requestedInstance.toLowerCase()]) {
			target.providerInstanceId = T3_PROVIDER_ALIASES[requestedInstance.toLowerCase()];
		}
		if (requestedDriver) target.driverKind = normalizeDriverKind(requestedDriver);
		return { target };
	}

	const enabled = capabilities.providers.filter((p) => p.canRunChildTask);
	const finalize = (provider: T3ProviderCapability, model = requestedModel): ResolvedT3Target => {
		const modelInfo = findModel(provider, model);
		const resolvedModel = modelInfo?.id ?? model;
		const next: T3TargetInput = {
			...target,
			providerInstanceId: provider.providerInstanceId,
			...(requestedDriver ? { driverKind: provider.driverKind } : {}),
			...(resolvedModel !== undefined ? { model: resolvedModel } : {}),
		};
		return { target: next, provider, ...(modelInfo ? { modelInfo } : {}) };
	};

	// 1. Explicit providerInstanceId (or alias / displayName passed in providerInstanceId).
	if (requestedInstance) {
		const lower = requestedInstance.toLowerCase();
		const exact = capabilities.providers.find((p) => p.providerInstanceId === requestedInstance) ?? capabilities.providers.find((p) => p.providerInstanceId.toLowerCase() === lower);
		if (exact) {
			const isGenericDriverInstance = exact.providerInstanceId.toLowerCase() === exact.driverKind.toLowerCase();
			if (exact.canRunChildTask) {
				// If a generic instance is enabled with no listed models while an enabled sibling explicitly serves the model, prefer the sibling.
				if (isGenericDriverInstance && requestedModel && exact.models.length === 0) {
					const siblingWithModel = enabled.find((p) => p.providerInstanceId !== exact.providerInstanceId && p.driverKind.toLowerCase() === exact.driverKind.toLowerCase() && Boolean(findModel(p, requestedModel)));
					if (siblingWithModel) return finalize(siblingWithModel);
				}
				return finalize(exact);
			}
			const siblings = enabled.filter((p) => p.driverKind.toLowerCase() === exact.driverKind.toLowerCase());
			if (isGenericDriverInstance && siblings.length > 0) {
				return finalize(pickBest(siblings, requestedModel));
			}
			const reason = exact.constraints.join("; ") || "disabled";
			if (siblings.length > 0) {
				throw new Error(`Provider ${exact.providerInstanceId} cannot run a child task (${reason}). Enabled ${exact.driverKind} instances: ${siblings.map((p) => p.providerInstanceId).join(", ")}.`);
			}
			throw new Error(`Provider ${exact.providerInstanceId} cannot run a child task (${reason}) and no other ${exact.driverKind} instance is enabled. Enabled providers: ${formatEnabled(enabled)}.`);
		}

		// Not an exact providerInstanceId: try alias / driverKind, then displayName.
		const normalizedDriver = normalizeDriverKind(requestedInstance).toLowerCase();
		const byDriver = enabled.filter((p) => p.driverKind.toLowerCase() === normalizedDriver);
		if (byDriver.length > 0) return finalize(pickBest(byDriver, requestedModel, requestedInstance));

		const byDisplay = enabled.filter((p) => p.displayName?.toLowerCase() === lower);
		if (byDisplay.length > 0) return finalize(pickBest(byDisplay, requestedModel));

		const disabledMatch = capabilities.providers.find((p) => !p.canRunChildTask && (p.driverKind.toLowerCase() === normalizedDriver || p.displayName?.toLowerCase() === lower));
		if (disabledMatch) {
			const reason = disabledMatch.constraints.join("; ") || "disabled";
			throw new Error(`Provider ${requestedInstance} cannot run a child task (${reason}) and no enabled ${disabledMatch.driverKind} instance is available. Enabled providers: ${formatEnabled(enabled)}.`);
		}
		return { target };
	}

	// 2. Explicit driverKind without providerInstanceId.
	if (requestedDriver) {
		const normalizedDriver = normalizeDriverKind(requestedDriver);
		const byDriver = enabled.filter((p) => p.driverKind.toLowerCase() === normalizedDriver.toLowerCase());
		if (byDriver.length > 0) return finalize(pickBest(byDriver, requestedModel, normalizedDriver));
		const disabledMatch = capabilities.providers.find((p) => !p.canRunChildTask && p.driverKind.toLowerCase() === normalizedDriver.toLowerCase());
		if (disabledMatch) {
			const reason = disabledMatch.constraints.join("; ") || "disabled";
			throw new Error(`Provider driver ${requestedDriver} cannot run a child task (${reason}). Enabled providers: ${formatEnabled(enabled)}.`);
		}
		target.driverKind = normalizedDriver;
		return { target };
	}

	// 3. Only model specified: check inherited provider, exact model match across enabled providers, or T3 prefix in model string.
	if (requestedModel) {
		const inherited = capabilities.inheritedProviderInstanceId ? enabled.find((p) => p.providerInstanceId === capabilities.inheritedProviderInstanceId) : undefined;
		if (inherited && findModel(inherited, requestedModel)) {
			return { target, provider: inherited, modelInfo: findModel(inherited, requestedModel) };
		}
		const matching = enabled.filter((p) => Boolean(findModel(p, requestedModel)));
		if (matching.length > 0) {
			return finalize(pickBest(matching, requestedModel, capabilities.inheritedProviderInstanceId));
		}
		const split = splitProviderPrefix(requestedModel);
		if (split && isKnownT3ProviderPrefix(split.prefix, capabilities)) {
			return resolveT3Target({ ...target, providerInstanceId: split.prefix, model: split.rest }, capabilities);
		}
	}

	return { target };
}

/**
 * Fetch `orchestrator_capabilities` directly from T3's MCP endpoint using the process's env vars
 * (`T3_MCP_URL` + `T3_MCP_BEARER_TOKEN` in Pi, or `T3_ACP_MCP_ENDPOINT` + `T3_ACP_MCP_AUTHORIZATION`
 * in Antigravity). Returns undefined outside T3 or on any transport error.
 */
export async function fetchCapabilitiesFromEnv(env: NodeJS.ProcessEnv = process.env, signal?: AbortSignal): Promise<T3Capabilities | undefined> {
	const endpoint = env.T3_MCP_URL || env.T3_ACP_MCP_ENDPOINT;
	const authorization = env.T3_MCP_BEARER_TOKEN ? `Bearer ${env.T3_MCP_BEARER_TOKEN}` : env.T3_ACP_MCP_AUTHORIZATION;
	if (!endpoint || !authorization) return undefined;
	const client = new T3Mcp(endpoint, authorization);
	try {
		const timeout = AbortSignal.timeout(5_000);
		const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
		const call = client.callTool("orchestrator_capabilities", {});
		const result = await Promise.race([
			call,
			new Promise<never>((_, reject) => combined.addEventListener("abort", () => reject(combined.reason), { once: true })),
		]);
		if (result.isError) return undefined;
		const answer = mcpAnswer(result);
		if (answer?.data) return parseCapabilities(answer.data);
		const text = answer?.text ?? blockText(result.content ?? []);
		try {
			return parseCapabilities(JSON.parse(text));
		} catch {
			return undefined;
		}
	} catch {
		return undefined;
	} finally {
		await client.close().catch(() => undefined);
	}
}
