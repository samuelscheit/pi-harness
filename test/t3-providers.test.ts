import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { extendDelegateTool } from "../extensions/workflow/delegate-tool.ts";
import { defaultLowEffortOptions, parseCapabilities, resolveT3Target } from "../extensions/workflow/t3-providers.ts";
import { T3, T3_DELEGATE, T3_PREFIX, T3Child } from "../extensions/workflow/t3.ts";

const RAW_CAPABILITIES = {
	inheritedProviderInstanceId: "pi",
	inheritedModel: "google-ai-ultra/gemini-4-neon",
	providers: [
		{
			providerInstanceId: "codex",
			driverKind: "codex",
			displayName: "Frank",
			models: [
				{ id: "gpt-6.3-astra", options: [{ id: "reasoningEffort", values: ["low", "medium", "high"], default: "medium" }] },
				{ id: "gpt-6.2-sol", options: [{ id: "reasoningEffort", values: ["low", "medium", "high"], default: "low" }] },
			],
			canRunChildTask: true,
			canRunCrossProviderChildTask: true,
			constraints: [],
		},
		{
			providerInstanceId: "codex_minter",
			driverKind: "codex",
			displayName: "Minter",
			models: [{ id: "gpt-6.3-astra", options: [{ id: "reasoningEffort", values: ["low", "medium", "high"], default: "low" }] }],
			canRunChildTask: true,
			canRunCrossProviderChildTask: true,
			constraints: [],
		},
		{
			providerInstanceId: "codex_disabled",
			driverKind: "codex",
			displayName: "Old Codex",
			models: [],
			canRunChildTask: false,
			canRunCrossProviderChildTask: false,
			constraints: ["Provider instance is disabled."],
		},
		{
			providerInstanceId: "claudeAgent",
			driverKind: "claudeAgent",
			displayName: "Claude",
			models: [{ id: "claude-haiku-5-5", options: [{ id: "effort", values: ["low", "medium", "high"], default: "medium" }] }],
			canRunChildTask: false,
			canRunCrossProviderChildTask: false,
			constraints: ["Provider instance is disabled."],
		},
		{
			providerInstanceId: "antigravity",
			driverKind: "antigravity",
			displayName: "Antigravity",
			models: [],
			canRunChildTask: false,
			canRunCrossProviderChildTask: false,
			constraints: ["Provider instance is disabled."],
		},
		{
			providerInstanceId: "antigravity_gemini",
			driverKind: "antigravity",
			displayName: "Gemini",
			models: [],
			canRunChildTask: true,
			canRunCrossProviderChildTask: true,
			constraints: [],
		},
		{
			providerInstanceId: "antigravity_yunite",
			driverKind: "antigravity",
			displayName: "Antigravity",
			models: [
				{ id: "gemini-4-neon", options: [{ id: "thought_level", values: ["low", "medium", "high"], default: "high" }] },
				{ id: "gemini-4-hydrogen", options: [{ id: "thought_level", values: ["low", "medium", "high"], default: "high" }] },
			],
			canRunChildTask: true,
			canRunCrossProviderChildTask: true,
			constraints: [],
		},
		{
			providerInstanceId: "pi",
			driverKind: "pi",
			displayName: "Pi",
			models: [
				{ id: "anthropic/claude-opus-5-5", options: [{ id: "thinking", values: ["low", "medium", "high"] }] },
				{ id: "google-ai-ultra/gemini-4-hydrogen", options: [{ id: "thinking", values: ["low", "medium", "high"] }] },
			],
			canRunChildTask: true,
			canRunCrossProviderChildTask: true,
			constraints: [],
		},
	],
};

const CAPS = parseCapabilities(RAW_CAPABILITIES)!;

describe("resolveT3Target", () => {
	test("maps disabled default driver instance to enabled sibling serving the requested model", () => {
		const resolved = resolveT3Target({ providerInstanceId: "antigravity", model: "gemini-4-hydrogen", options: { thought_level: "low" } }, CAPS);
		assert.deepEqual(resolved.target, {
			providerInstanceId: "antigravity_yunite",
			model: "gemini-4-hydrogen",
			options: { thought_level: "low" },
		});
		assert.equal(resolved.provider?.driverKind, "antigravity");
		assert.equal(resolved.modelInfo?.id, "gemini-4-hydrogen");
	});

	test("prefers enabled sibling with models even when model is omitted", () => {
		const resolved = resolveT3Target({ providerInstanceId: "antigravity" }, CAPS);
		assert.equal(resolved.target.providerInstanceId, "antigravity_yunite");
	});

	test("resolves driverKind-only targets, aliases, and displayNames", () => {
		assert.equal(resolveT3Target({ driverKind: "antigravity", model: "gemini-4-neon" }, CAPS).target.providerInstanceId, "antigravity_yunite");
		assert.equal(resolveT3Target({ providerInstanceId: "agy", model: "gemini-4-hydrogen" }, CAPS).target.providerInstanceId, "antigravity_yunite");
		assert.equal(resolveT3Target({ providerInstanceId: "Minter", model: "gpt-6.3-astra" }, CAPS).target.providerInstanceId, "codex_minter");
		assert.equal(resolveT3Target({ driverKind: "codex", model: "gpt-6.2-sol" }, CAPS).target.providerInstanceId, "codex");
	});

	test("infers provider when only model is passed (bare or with T3 prefix) while keeping inherited provider models", () => {
		assert.deepEqual(resolveT3Target({ model: "gemini-4-hydrogen" }, CAPS).target, {
			providerInstanceId: "antigravity_yunite",
			model: "gemini-4-hydrogen",
		});
		assert.deepEqual(resolveT3Target({ model: "antigravity/gemini-4-hydrogen" }, CAPS).target, {
			providerInstanceId: "antigravity_yunite",
			model: "gemini-4-hydrogen",
		});
		assert.deepEqual(resolveT3Target({ model: "codex/gpt-6.2-sol" }, CAPS).target, {
			providerInstanceId: "codex",
			model: "gpt-6.2-sol",
		});
		// Inherited provider (pi) already serves this model verbatim: leave target unchanged.
		assert.deepEqual(resolveT3Target({ model: "google-ai-ultra/gemini-4-hydrogen" }, CAPS).target, {
			model: "google-ai-ultra/gemini-4-hydrogen",
		});
	});

	test("refuses disabled explicitly-named instance and disabled driver with no enabled sibling", () => {
		assert.throws(
			() => resolveT3Target({ providerInstanceId: "codex_disabled", model: "gpt-6.2-sol" }, CAPS),
			/Provider codex_disabled cannot run a child task.*Enabled codex instances: codex, codex_minter/,
		);
		assert.throws(
			() => resolveT3Target({ providerInstanceId: "claudeAgent", model: "claude-haiku-5-5" }, CAPS),
			/Provider claudeAgent cannot run a child task.*no other claudeAgent instance is enabled/,
		);
		assert.throws(
			() => resolveT3Target({ driverKind: "claudeAgent" }, CAPS),
			/Provider driver claudeAgent cannot run a child task/,
		);
	});

	test("defaultLowEffortOptions uses model metadata when present and falls back by driverKind", () => {
		assert.deepEqual(defaultLowEffortOptions("pi"), { thinking: "low" });
		assert.deepEqual(defaultLowEffortOptions("antigravity"), { thought_level: "low" });
		assert.deepEqual(defaultLowEffortOptions("codex"), { reasoningEffort: "low" });
		assert.deepEqual(defaultLowEffortOptions("claudeAgent"), { effort: "low" });
		assert.deepEqual(defaultLowEffortOptions("unknown"), {});
		assert.deepEqual(defaultLowEffortOptions("custom", { id: "x", options: [{ id: "reasoningEffort", values: ["minimal", "high"] }] }), { reasoningEffort: "minimal" });
	});
});

describe("T3Child and delegate-tool target resolution", () => {
	let dir: string;
	beforeEach(() => {
		dir = realpathSync(mkdtempSync(join(tmpdir(), "t3-providers-")));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	test("T3Child resolves target via orchestrator_capabilities before calling delegate_task", async () => {
		const seen: { name: string; args: Record<string, unknown> }[] = [];
		const t3 = new T3(async (name, args) => {
			seen.push({ name, args });
			if (name === "orchestrator_capabilities") return RAW_CAPABILITIES;
			if (name === "delegate_task") {
				return {
					taskId: "task-1",
					childThreadId: "thread-1",
					link: "t3://thread-1",
					childRunId: "run-1",
					providerInstanceId: (args.target as { providerInstanceId?: string })?.providerInstanceId,
					status: "completed",
					waitTimedOut: false,
				};
			}
			if (name === "task_status") return { summary: "ok" };
			throw new Error(`unexpected ${name}`);
		});
		const child = new T3Child(t3, { title: "test", target: { providerInstanceId: "antigravity", model: "gemini-4-neon" } });
		await child.run("hello", "req-1", new AbortController().signal, () => undefined);
		const start = seen.find((c) => c.name === "delegate_task")!;
		assert.deepEqual(start.args.target, { providerInstanceId: "antigravity_yunite", model: "gemini-4-neon" });
		assert.equal(child.provider, "antigravity_yunite");
	});

	test("extendDelegateTool resolves delegate_task target using cached orchestrator_capabilities tool_result", async () => {
		const handlers = new Map<string, ((event: unknown, ctx: ExtensionContext) => unknown)[]>();
		const pi = {
			on: (event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) => {
				handlers.set(event, [...(handlers.get(event) ?? []), fn]);
			},
			getAllTools: () => [],
		} as unknown as ExtensionAPI;

		extendDelegateTool(pi, dir, () => undefined, { loadCapabilities: async () => undefined });
		const ctx = { cwd: dir, sessionManager: { getSessionId: () => "caller" }, modelRegistry: { find: () => undefined } } as unknown as ExtensionContext;

		// Simulate an earlier `orchestrator_capabilities` tool result in the session.
		for (const fn of handlers.get("tool_result") ?? []) {
			await fn({ toolName: `${T3_PREFIX}orchestrator_capabilities`, toolCallId: "cap-1", isError: false, content: [{ type: "text", text: JSON.stringify(RAW_CAPABILITIES) }] }, ctx);
		}

		// Now call delegate_task targeting disabled `antigravity`: it resolves in place to `antigravity_yunite`.
		const input: Record<string, unknown> = { task: "do work", target: { providerInstanceId: "antigravity", model: "gemini-4-hydrogen" } };
		for (const fn of handlers.get("tool_call") ?? []) {
			const res = await fn({ toolName: T3_DELEGATE, toolCallId: "del-1", input }, ctx);
			assert.equal(res, undefined);
		}
		assert.deepEqual(input.target, { providerInstanceId: "antigravity_yunite", model: "gemini-4-hydrogen" });

		// A disabled driver with no enabled sibling is blocked with a clear reason.
		const blockedInput: Record<string, unknown> = { task: "do work", target: { providerInstanceId: "claudeAgent", model: "claude-haiku-5-5" } };
		let blocked: unknown;
		for (const fn of handlers.get("tool_call") ?? []) {
			blocked = await fn({ toolName: T3_DELEGATE, toolCallId: "del-2", input: blockedInput }, ctx);
		}
		assert.match(String((blocked as { reason?: string })?.reason), /Provider claudeAgent cannot run a child task/);
	});
});
