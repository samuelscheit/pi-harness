// Models banned for work (config/models.json, extensions/lib/banned-models.ts) and every place that
// refuses choosing one: delegations, a workflow's delegate() (fix_loop's too), llm() and in-process
// children (resolveModel), and t3's delegate_task as patched (scripts/patch-t3.ts).

import assert from "node:assert/strict";
import * as NodeFS from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as NodePath from "node:path";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { type BannedModels, bannedModelId, bannedModelRefusal, bannedModels, bannedTargetRefusal } from "../extensions/lib/banned-models.ts";
import { delegateOptions } from "../extensions/workflow/delegate.ts";
import { delegateProblem } from "../extensions/workflow/delegation.ts";
import { llm } from "../extensions/workflow/llm.ts";
import { resolveModel } from "../extensions/workflow/models.ts";
import { BANNED_MODELS } from "../scripts/patch-t3.ts";

const IDS = ["gpt-6-luna", "gpt-5.6"];
const BANNED: BannedModels = { ids: IDS, why: "unreliable", instead: "gemini-4-neon or anthropic/claude-opus-5-5" };
/** A runtime any use of fails: a banned model must be refused before the catalog is asked. */
const untouchable = new Proxy({}, { get: () => assert.fail("the runtime was used for a banned model") }) as unknown as ModelRuntime;

describe("which models are banned", () => {
	test("any provider prefix, case, spaces and underscores; variants of a banned id; not a longer version or another model", () => {
		for (const spec of ["gpt-6-luna", "gateway/gpt-6-luna", "GATEWAY/GPT-6-LUNA", "openai/gpt-5.6", "gpt-5.6", " GPT 5.6 ", "gpt_5.6", "gpt-5.6-mini", "gpt-5.6:latest", "gpt-5.6@2026-01-01", "gpt-6-luna-high", "a/b/gpt-5.6", "gateway/ gpt-5.6"]) {
			assert.ok(bannedModelId(spec, IDS), `${spec} is banned`);
		}
		assert.equal(bannedModelId("gateway/gpt-6-luna", IDS), "gpt-6-luna");
		assert.equal(bannedModelId("Gpt 5.6 mini", IDS), "gpt-5.6");
		for (const spec of ["gpt-5.60", "gpt-5.5", "gpt-5", "gpt-6", "gpt-6-lunar", "luna", "gemini-4-neon", "antigravity/gemini-4-neon", "anthropic/claude-opus-5-5", "gpt-5.6/other", ""]) {
			assert.equal(bannedModelId(spec, IDS), undefined, `${spec} is allowed`);
		}
		assert.equal(bannedModelId("gpt-5.6", []), undefined, "an empty list bans nothing");
		assert.equal(bannedModelId("gpt-5.6", [" GPT-5.6 "]), " GPT-5.6 ", "the list's own case and spaces do not matter");
	});

	test("the refusal names the model, the banned id, why and what to use instead; non-strings and a missing list refuse nothing", () => {
		assert.equal(bannedModelRefusal("gateway/gpt-5.6", BANNED), "Model gateway/gpt-5.6 is banned for work (gpt-5.6: unreliable; config/models.json). Use gemini-4-neon or anthropic/claude-opus-5-5.");
		assert.equal(bannedModelRefusal("anthropic/claude-opus-5-5", BANNED), undefined);
		for (const spec of [undefined, null, 5, { model: "gpt-5.6" }]) assert.equal(bannedModelRefusal(spec, BANNED), undefined);
		assert.equal(bannedModelRefusal("gpt-5.6", undefined), undefined);
		assert.equal(bannedModelRefusal("gpt-5.6", { why: "", instead: "" } as unknown as BannedModels), undefined);
	});

	test("config/models.json bans gpt-6-luna and gpt-5.6 and points to Gemini 4 Neon and Claude Opus", () => {
		const banned = bannedModels();
		assert.ok(bannedModelId("gateway/gpt-6-luna", banned.ids));
		assert.ok(bannedModelId("gateway/gpt-5.6", banned.ids));
		assert.match(banned.instead, /antigravity.*gemini-4-neon/);
		assert.match(banned.instead, /anthropic\/claude-opus-5-5/);
	});

	test("a delegation's target: an object, t3's JSON string of one; no model, a broken string or no target refuse nothing", () => {
		assert.match(bannedTargetRefusal({ model: "gpt-6-luna" }, BANNED)!, /banned/);
		assert.match(bannedTargetRefusal(JSON.stringify({ providerInstanceId: "pi", model: "gateway/gpt-5.6" }), BANNED)!, /banned/);
		for (const target of [undefined, null, {}, { providerInstanceId: "codex" }, "{not json", '"gpt-5.6"', { options: { model: "gpt-5.6" } }]) {
			assert.equal(bannedTargetRefusal(target, BANNED), undefined, JSON.stringify(target));
		}
	});
});

describe("choosing a banned model for work is refused", () => {
	test("delegate_task's and delegate()'s arguments (fix_loop's model is delegate()'s target.model)", () => {
		assert.match(delegateProblem({ task: "x", target: { model: "gateway/gpt-5.6" } })!, /banned for work/);
		assert.equal(delegateProblem({ task: "x", target: { model: "anthropic/claude-sonnet-5-5" } }), undefined);
		assert.throws(() => delegateOptions({ target: { model: "gateway/gpt-6-luna" }, title: "fix" }), /delegate\(\): Model gateway\/gpt-6-luna is banned for work/);
		assert.doesNotThrow(() => delegateOptions({ target: { model: "antigravity/gemini-4-neon" } }));
	});

	test("every model a workflow resolves: llm()'s option and in-process children, before the catalog is asked", async () => {
		assert.throws(() => resolveModel(untouchable, "gateway/GPT-5.6"), /banned for work/);
		const env = { runtime: untouchable, cache: new Map(), signal: new AbortController().signal, spend: () => {}, counted: () => {} };
		await assert.rejects(llm("hi", { model: "gateway/gpt-6-luna" }, env), /Model gateway\/gpt-6-luna is banned for work/);
	});

	test("t3's delegate_task as patched: the harness's own check on the current release's config, re-read at each call; no config refuses nothing", () => {
		const agentDir = mkdtempSync(join(tmpdir(), "banned-models-"));
		try {
			const piHarnessBannedModel = new Function("NodeFS", "NodePath", "piTemplatesDir", `${BANNED_MODELS}\nreturn piHarnessBannedModel;`)(NodeFS, NodePath, (env: NodeJS.ProcessEnv) => join(env.PI_CODING_AGENT_DIR!, "templates")) as (model: unknown, env: NodeJS.ProcessEnv) => string | undefined;
			const env = { PI_CODING_AGENT_DIR: agentDir };
			assert.equal(piHarnessBannedModel("gpt-5.6", env), undefined, "no release: nothing refused");
			const config = join(agentDir, "harness", "current", "config");
			mkdirSync(config, { recursive: true });
			writeFileSync(join(config, "models.json"), JSON.stringify({ banned: BANNED }));
			assert.equal(piHarnessBannedModel("gateway/gpt-5.6", env), bannedModelRefusal("gateway/gpt-5.6", BANNED));
			assert.match(piHarnessBannedModel("GPT-6-LUNA-high", env)!, /banned for work/);
			assert.equal(piHarnessBannedModel("gemini-4-neon", env), undefined);
			assert.equal(piHarnessBannedModel(undefined, env), undefined, "no model given: inherited, checked once resolved");
			writeFileSync(join(config, "models.json"), JSON.stringify({ banned: { ...BANNED, ids: ["gemini-4-neon"] } }));
			assert.equal(piHarnessBannedModel("gpt-5.6", env), undefined, "an edit applies at the next call");
			assert.match(piHarnessBannedModel("gemini-4-neon", env)!, /banned/);
			writeFileSync(join(config, "models.json"), "{broken");
			assert.equal(piHarnessBannedModel("gemini-4-neon", env), undefined, "a broken file refuses nothing");
		} finally {
			rmSync(agentDir, { recursive: true, force: true });
		}
	});
});
