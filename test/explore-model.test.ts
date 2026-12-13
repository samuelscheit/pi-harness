import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { AGY_EXPLORER_MODEL, ANTHROPIC_EXPLORER_MODEL, OPENAI_EXPLORER_MODEL, parseExplorerModelOverride, resolveExplorerTarget } from "../extensions/explore/model.ts";
import { parseCapabilities } from "../extensions/workflow/t3-providers.ts";

const LIVE_CAPS = parseCapabilities({
	inheritedProviderInstanceId: "pi",
	inheritedModel: "google-ai-ultra/gemini-4-neon",
	providers: [
		{
			providerInstanceId: "codex",
			driverKind: "codex",
			displayName: "Frank",
			models: [{ id: "gpt-6.2-sol", options: [{ id: "reasoningEffort", values: ["low", "medium", "high"], default: "low" }] }],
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
			providerInstanceId: "antigravity_gemini",
			driverKind: "antigravity",
			displayName: "Gemini",
			models: [],
			canRunChildTask: true,
			canRunCrossProviderChildTask: true,
			constraints: [],
		},
		{
			providerInstanceId: "pi",
			driverKind: "pi",
			displayName: "Pi",
			models: [
				{ id: "anthropic/claude-haiku-5-5", options: [{ id: "thinking", values: ["off", "low", "medium", "high"] }] },
				{ id: "google-ai-ultra/gemini-4-hydrogen", options: [{ id: "thinking", values: ["low", "medium", "high"] }] },
			],
			canRunChildTask: true,
			canRunCrossProviderChildTask: true,
			constraints: [],
		},
	],
})!;

describe("resolveExplorerTarget", () => {
	test("routes agy harness to antigravity gemini-4-hydrogen", () => {
		assert.deepEqual(resolveExplorerTarget({ harness: "agy", callerModel: "gemini-4-neon" }), {
			providerInstanceId: "antigravity",
			model: AGY_EXPLORER_MODEL,
			t3Options: { thought_level: "low" },
		});
		assert.deepEqual(resolveExplorerTarget({ harness: "agy" }), {
			providerInstanceId: "antigravity",
			model: AGY_EXPLORER_MODEL,
			t3Options: { thought_level: "low" },
		});
	});

	test("routes pi + anthropic caller model to haiku", () => {
		for (const callerModel of ["anthropic/claude-opus-5-5", "anthropic/claude-sonnet-5-5", "gateway/claude-opus-5-5"]) {
			assert.deepEqual(resolveExplorerTarget({ harness: "pi", callerModel }), {
				providerInstanceId: "pi",
				model: ANTHROPIC_EXPLORER_MODEL,
				t3Options: { thinking: "low" },
			});
		}
	});

	test("routes pi + openai caller model to gateway/gpt-6-luna", () => {
		for (const callerModel of ["openai/gpt-5.4", "openai-codex/gpt-5.3-codex", "gateway/gpt-6-luna", "openai/o3-mini"]) {
			assert.deepEqual(resolveExplorerTarget({ harness: "pi", callerModel }), {
				providerInstanceId: "pi",
				model: OPENAI_EXPLORER_MODEL,
				t3Options: { thinking: "low" },
			});
		}
	});

	test("falls back to anthropic haiku when harness and caller model are unknown", () => {
		assert.deepEqual(resolveExplorerTarget({}), {
			providerInstanceId: "pi",
			model: ANTHROPIC_EXPLORER_MODEL,
			t3Options: { thinking: "low" },
		});
		assert.deepEqual(resolveExplorerTarget({ harness: "pi", callerModel: "custom/other-model" }), {
			providerInstanceId: "pi",
			model: ANTHROPIC_EXPLORER_MODEL,
			t3Options: { thinking: "low" },
		});
	});

	test("explicit model override takes precedence over harness and caller model", () => {
		assert.deepEqual(resolveExplorerTarget({ harness: "agy", callerModel: "gemini-4-neon", overrideModel: "anthropic/claude-haiku-5-5" }), {
			providerInstanceId: "pi",
			model: "anthropic/claude-haiku-5-5",
			t3Options: { thinking: "low" },
		});
		assert.deepEqual(resolveExplorerTarget({ harness: "pi", callerModel: "anthropic/claude-opus-5-5", overrideModel: "antigravity/gemini-4-hydrogen" }), {
			providerInstanceId: "antigravity",
			model: "gemini-4-hydrogen",
			t3Options: { thought_level: "low" },
		});
		assert.deepEqual(resolveExplorerTarget({ harness: "pi", overrideModel: "antigravity_samuel:gemini-4-hydrogen" }), {
			providerInstanceId: "antigravity_samuel",
			model: "gemini-4-hydrogen",
			t3Options: { thought_level: "low" },
		});
		assert.deepEqual(parseExplorerModelOverride("gemini-4-hydrogen", "pi"), {
			providerInstanceId: "antigravity",
			model: "gemini-4-hydrogen",
			t3Options: { thought_level: "low" },
		});
	});

	test("parses other T3 providers and aliases statically without capabilities", () => {
		assert.deepEqual(parseExplorerModelOverride("codex/gpt-6.2-sol", "pi"), {
			providerInstanceId: "codex",
			model: "gpt-6.2-sol",
			t3Options: { reasoningEffort: "low" },
		});
		assert.deepEqual(parseExplorerModelOverride("codex_minter:gpt-6.3-astra", "pi"), {
			providerInstanceId: "codex_minter",
			model: "gpt-6.3-astra",
			t3Options: { reasoningEffort: "low" },
		});
		assert.deepEqual(parseExplorerModelOverride("agy/gemini-4-hydrogen", "pi"), {
			providerInstanceId: "antigravity",
			model: "gemini-4-hydrogen",
			t3Options: { thought_level: "low" },
		});
		assert.deepEqual(parseExplorerModelOverride("claudeAgent/claude-haiku-5-5", "pi"), {
			providerInstanceId: "claudeAgent",
			model: "claude-haiku-5-5",
			t3Options: { effort: "low" },
		});
		assert.deepEqual(parseExplorerModelOverride("pi/google-ai-ultra/gemini-4-hydrogen", "pi"), {
			providerInstanceId: "pi",
			model: "google-ai-ultra/gemini-4-hydrogen",
			t3Options: { thinking: "low" },
		});
		assert.deepEqual(parseExplorerModelOverride("google-ai-ultra/gemini-4-hydrogen", "pi"), {
			providerInstanceId: "pi",
			model: "google-ai-ultra/gemini-4-hydrogen",
			t3Options: { thinking: "low" },
		});
	});

	test("resolves disabled default provider to enabled sibling and supports all T3 providers with live capabilities", () => {
		assert.deepEqual(resolveExplorerTarget({ harness: "pi", overrideModel: "antigravity/gemini-4-hydrogen", capabilities: LIVE_CAPS }), {
			providerInstanceId: "antigravity_yunite",
			model: "gemini-4-hydrogen",
			t3Options: { thought_level: "low" },
		});
		assert.deepEqual(resolveExplorerTarget({ harness: "agy", callerModel: "gemini-4-neon", capabilities: LIVE_CAPS }), {
			providerInstanceId: "antigravity_yunite",
			model: "gemini-4-hydrogen",
			t3Options: { thought_level: "low" },
		});
		assert.deepEqual(resolveExplorerTarget({ harness: "pi", overrideModel: "agy/gemini-4-hydrogen", capabilities: LIVE_CAPS }), {
			providerInstanceId: "antigravity_yunite",
			model: "gemini-4-hydrogen",
			t3Options: { thought_level: "low" },
		});
		assert.deepEqual(resolveExplorerTarget({ harness: "pi", overrideModel: "gpt-6.2-sol", capabilities: LIVE_CAPS }), {
			providerInstanceId: "codex",
			model: "gpt-6.2-sol",
			t3Options: { reasoningEffort: "low" },
		});
		assert.deepEqual(resolveExplorerTarget({ harness: "pi", overrideModel: "Minter/gpt-6.3-astra", capabilities: LIVE_CAPS }), {
			providerInstanceId: "codex_minter",
			model: "gpt-6.3-astra",
			t3Options: { reasoningEffort: "low" },
		});
		assert.deepEqual(resolveExplorerTarget({ harness: "pi", overrideModel: "google-ai-ultra/gemini-4-hydrogen", capabilities: LIVE_CAPS }), {
			providerInstanceId: "pi",
			model: "google-ai-ultra/gemini-4-hydrogen",
			t3Options: { thinking: "low" },
		});
		assert.throws(
			() => resolveExplorerTarget({ harness: "pi", overrideModel: "claudeAgent/claude-haiku-5-5", capabilities: LIVE_CAPS }),
			/Provider claudeAgent cannot run a child task.*no other claudeAgent instance is enabled/,
		);
	});
});
