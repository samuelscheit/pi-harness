import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { AGY_EXPLORER_MODEL, ANTHROPIC_EXPLORER_MODEL, OPENAI_EXPLORER_MODEL, parseExplorerModelOverride, resolveExplorerTarget } from "../extensions/explore/model.ts";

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
});
