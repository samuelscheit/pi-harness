// The harness's extension of t3's `delegate_task` (t3.ts): `schema`, `system` and `tools`, for the
// model directly as for a workflow's delegate() (delegate.ts), and the check of `fork`.
//
// The tool is t3's: its MCP bridge (a Pi extension t3 loads with `-e`, before the harness) registers
// it, and Pi keeps the first registration of a name, so a harness tool of the same name would never
// be called. The seam is Pi's own tool pipeline instead:
// - the schema: the harness adds its properties to the registered tool's parameter schema in place,
//   whenever the session starts, a run starts or a turn starts (the bridge registers its tools anew
//   on some events), before any call is validated against it, so the model sees and may pass them;
// - the call: a `tool_call` handler (it runs for the model's calls and for calls a tool makes, such
//   as a workflow's) turns the harness's keys into a delegation spec (delegation.ts) and the task
//   into its first message, and leaves t3 the rest; invalid arguments block the call with the
//   reason. A `template` is resolved (built or rebuilt when stale, extensions/template) into the
//   session file t3 forks the child from (`forkSessionFile`) and the template's model; `fork` and `forkThreadId` pass through to t3 untouched (a t3 that does not know them
//   refuses them), checked first: a fork takes its source's provider, model, options, system
//   prompt and tools, so it goes with none of target, system and tools;
// - the result: the child (child.ts) ends its run's final message with the submitted object, so it
//   is part of the task's result wherever t3 reports it. A child on another provider than Pi finds
//   its delegation by its thread (agy/mcp/server.ts `submit_result`): t3's answer names the
//   thread, which the spec records.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { modelFinder } from "../template/index.ts";
import { templateNames, templateUse } from "../template/store.ts";
import { DELEGATE_EXTENSION, type DelegationSpec, delegationsDir, prepareDelegation, readSpec, writeSpec } from "./delegation.ts";
import { fetchCapabilitiesFromEnv, parseCapabilities, resolveT3Target, type T3Capabilities, type T3TargetInput } from "./t3-providers.ts";
import { T3_DELEGATE, T3_PREFIX } from "./t3.ts";

/** The bridge also registers each tool under a hidden canonical name. */
export const DELEGATE_TOOLS = new Set([T3_DELEGATE, T3_DELEGATE.replace("mcp__t3-code__", "mcp__t3_code__")]);
const CAPABILITIES_TOOLS = new Set([`${T3_PREFIX}orchestrator_capabilities`, `${T3_PREFIX.replace("t3-code", "t3_code")}orchestrator_capabilities`]);
const CAPABILITIES_TTL_MS = 60_000;

export interface ExtendDelegateOptions {
	/** Optional capabilities loader override (tests). Default: fetch from T3 MCP env vars when not yet cached. */
	loadCapabilities?: () => Promise<T3Capabilities | undefined>;
}

/** `template`'s description with the templates usable here. */
export const templateDescription = (names: readonly string[]) =>
	`${DELEGATE_EXTENSION.template.description} ${names.length ? `Templates here: ${names.join(", ")}.` : "No templates exist here (.pi/templates/<name>.md)."}`;

/** Add the harness's properties to t3's delegate_task schemas, `template` naming `templates`; returns how many schemas changed. */
export function extendDelegateSchemas(pi: Pick<ExtensionAPI, "getAllTools">, templates: readonly string[] = []): number {
	let changed = 0;
	for (const tool of pi.getAllTools()) {
		if (!DELEGATE_TOOLS.has(tool.name)) continue;
		const properties = (tool.parameters as { properties?: Record<string, unknown> }).properties;
		if (!properties || typeof properties !== "object") continue;
		const missing = Object.keys(DELEGATE_EXTENSION).filter((key) => !(key in properties));
		for (const key of missing) properties[key] = structuredClone(DELEGATE_EXTENSION[key as keyof typeof DELEGATE_EXTENSION]);
		const template = properties.template as { description?: string };
		const description = templateDescription(templates);
		if (missing.length || template.description !== description) changed++;
		template.description = description;
	}
	return changed;
}

/** `specOf`: the calling session's own delegation spec: a fork of it keeps its system prompt and tools. */
export function extendDelegateTool(
	pi: ExtensionAPI,
	agentDir: string,
	specOf: (ctx: ExtensionContext) => DelegationSpec | undefined,
	options: ExtendDelegateOptions = {},
): void {
	const extend = (_event: unknown, ctx: ExtensionContext) => void extendDelegateSchemas(pi, templateNames(ctx.cwd, agentDir));
	pi.on("session_start", extend);
	pi.on("before_agent_start", extend);
	pi.on("turn_start", extend);

	/** Cached T3 capabilities from `orchestrator_capabilities` tool results or direct MCP lookup. */
	let cachedCaps: { at: number; value: T3Capabilities } | undefined;
	const loadCapabilities = async (): Promise<T3Capabilities | undefined> => {
		if (cachedCaps && Date.now() - cachedCaps.at < CAPABILITIES_TTL_MS) return cachedCaps.value;
		const loaded = await (options.loadCapabilities ?? fetchCapabilitiesFromEnv)();
		if (loaded) cachedCaps = { at: Date.now(), value: loaded };
		return loaded;
	};

	/** The spec each call in flight prepared, by tool call. */
	const specs = new Map<string, string>();
	pi.on("tool_call", async (event, ctx) => {
		if (!DELEGATE_TOOLS.has(event.toolName)) return;
		const input = event.input as Record<string, unknown>;
		let prepared: Record<string, unknown>;
		try {
			if (input.target && typeof input.target === "object" && !Array.isArray(input.target)) {
				const caps = await loadCapabilities();
				if (caps) {
					input.target = resolveT3Target(input.target as T3TargetInput, caps).target;
				}
			}
			const own = input.fork === true && input.forkThreadId === undefined ? specOf(ctx) : undefined;
			const template = typeof input.template === "string" ? await templateUse(input.template, ctx.cwd, agentDir, modelFinder((provider, id) => ctx.modelRegistry.find(provider, id))) : undefined;
			const delegation = prepareDelegation(input, delegationsDir(agentDir), { callerSessionId: ctx.sessionManager.getSessionId(), ...(own ? { inherit: own } : {}), ...(template ? { template } : {}) });
			prepared = delegation.input;
			if (delegation.spec) specs.set(event.toolCallId, delegation.spec.id);
		} catch (error) {
			return { block: true, reason: error instanceof Error ? error.message : String(error) };
		}
		if (prepared === input) return;
		// Changed in place: t3 gets this object.
		for (const key of Object.keys(input)) delete input[key];
		Object.assign(input, prepared);
	});
	pi.on("tool_result", (event) => {
		if (CAPABILITIES_TOOLS.has(event.toolName) && !event.isError) {
			const caps = capabilitiesOf(event.content);
			if (caps) cachedCaps = { at: Date.now(), value: caps };
		}
		const id = specs.get(event.toolCallId);
		if (id === undefined) return;
		specs.delete(event.toolCallId);
		const threadId = childThreadOf(event.content);
		const spec = readSpec(delegationsDir(agentDir), id);
		if (threadId && spec) writeSpec(delegationsDir(agentDir), { ...spec, threadId, run: 1 });
	});
}

/** Parse T3 capabilities from an `orchestrator_capabilities` tool result's text blocks. */
function capabilitiesOf(content: readonly { type: string; text?: string }[]): T3Capabilities | undefined {
	for (const block of content) {
		if (block.type !== "text" || !block.text) continue;
		try {
			const parsed = parseCapabilities(JSON.parse(block.text));
			if (parsed) return parsed;
		} catch {
			// Not JSON.
		}
	}
	return undefined;
}

/** The child's thread in t3's delegate_task answer (JSON text), if it names one. */
export function childThreadOf(content: readonly { type: string; text?: string }[]): string | undefined {
	for (const block of content) {
		if (block.type !== "text" || !block.text) continue;
		try {
			const value = JSON.parse(block.text) as { childThreadId?: unknown };
			if (typeof value.childThreadId === "string") return value.childThreadId;
		} catch {
			// Not t3's JSON answer.
		}
	}
	return undefined;
}
