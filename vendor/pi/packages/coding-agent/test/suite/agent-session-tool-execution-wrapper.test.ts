// pi.wrapToolExecution(wrapper): every tool call the model makes runs through the wrappers, in
// extension load order; calls a tool makes through ctx.executeTool() do not. A wrapper can give the
// tool another signal (its context and nested calls get it too) and return before the tool ends.

import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { getApiProvider, registerApiProvider, type ToolResultMessage } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import { DefaultResourceLoader } from "../../src/core/resource-loader.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { createHarness, type Harness } from "./harness.ts";

const text = (content: readonly { type: string; text?: string }[]) => content.map((c) => c.text ?? "").join("");

describe("pi.wrapToolExecution", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("wraps model-issued calls of every tool in load order, not nested calls; the signal it passes reaches the tool and its nested calls", async () => {
		const log: string[] = [];
		const signals = new Map<string, AbortSignal | undefined>();
		const own = new AbortController();
		const tools = (pi: ExtensionAPI) => {
			pi.registerTool({
				name: "leaf",
				label: "leaf",
				description: "A leaf.",
				parameters: Type.Object({ value: Type.String() }),
				execute: async (id, params, signal) => {
					signals.set(id, signal);
					return { content: [{ type: "text", text: `leaf ${params.value}` }], details: {} };
				},
			});
			pi.registerTool({
				name: "caller",
				label: "caller",
				description: "Calls leaf.",
				parameters: Type.Object({}),
				execute: async (id, _params, signal, _onUpdate, ctx) => {
					signals.set(id, signal);
					const nested = await ctx.executeTool("leaf", { value: "nested" });
					return { content: nested.result.content, details: {} };
				},
			});
			pi.on("tool_call", (event) => {
				if (event.toolName === "leaf" && !event.parentToolCallId) event.input.value = "changed";
			});
		};
		const outer = (pi: ExtensionAPI) =>
			pi.wrapToolExecution(async (execution, ctx) => {
				log.push(`outer ${execution.toolName} ${JSON.stringify(execution.input)} ${ctx.cwd ? "ctx" : "-"}`);
				const result = await execution.execute(own.signal, execution.onUpdate);
				return { ...result, content: [...result.content, { type: "text", text: " +outer" }] };
			});
		const inner = (pi: ExtensionAPI) =>
			pi.wrapToolExecution(async (execution) => {
				log.push(`inner ${execution.toolName} ${execution.signal === own.signal ? "own" : "turn"}`);
				return execution.execute(execution.signal, execution.onUpdate);
			});
		const harness = await createHarness({ extensionFactories: [tools, outer, inner] });
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("leaf", { value: "model" }), fauxToolCall("caller", {})], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");

		const results = harness.session.messages.filter((m): m is ToolResultMessage => m.role === "toolResult");
		expect(results.map((r) => text(r.content))).toEqual(["leaf changed +outer", "leaf nested +outer"]);
		expect(log).toEqual([
			'outer leaf {"value":"model"} ctx',
			"inner leaf own",
			"outer caller {} ctx",
			"inner caller own",
		]);
		const [leafId, callerId] = results.map((r) => r.toolCallId);
		expect(signals.get(leafId!)).toBe(own.signal);
		expect(signals.get(callerId!)).toBe(own.signal);
		expect(signals.get(`${callerId}/1`)).toBe(own.signal);
	});

	it("can return before the call ends: the turn goes on, the call keeps running", async () => {
		const { promise: released, resolve: release } = Promise.withResolvers<void>();
		let ended: Promise<unknown> | undefined;
		const harness = await createHarness({
			extensionFactories: [
				(pi: ExtensionAPI) => {
					pi.registerTool({
						name: "slow",
						label: "slow",
						description: "Slow.",
						parameters: Type.Object({}),
						execute: async () => {
							await released;
							return { content: [{ type: "text", text: "slow done" }], details: {} };
						},
					});
					pi.wrapToolExecution(async (execution) => {
						ended = execution.execute(undefined, () => {});
						return { content: [{ type: "text", text: "later" }], details: {} };
					});
				},
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("slow", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		const [result] = harness.session.messages.filter((m): m is ToolResultMessage => m.role === "toolResult");
		expect(text(result!.content)).toBe("later");
		release();
		expect(await ended).toMatchObject({ content: [{ type: "text", text: "slow done" }] });
	});

	it("a call moved to the background: its tool_execution_end says so, its real end follows once, after it, also when it came first", async () => {
		const ends: Array<() => void> = [];
		const extensionEnds: unknown[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi: ExtensionAPI) => {
					pi.registerTool({
						name: "job",
						label: "job",
						description: "A job.",
						parameters: Type.Object({ mode: Type.String() }),
						execute: async () => ({ content: [{ type: "text", text: "fast" }], details: {} }),
					});
					pi.on("tool_execution_end", (event) => void extensionEnds.push(event.background));
					pi.wrapToolExecution(async (execution) => {
						const mode = execution.input.mode;
						if (mode === "foreground") return execution.execute(execution.signal, execution.onUpdate);
						const moved = execution.moveToBackground();
						execution.moveToBackground();
						const end = () => {
							moved.end({
								result: { content: [{ type: "text", text: `${mode} failed` }], details: {} },
								isError: true,
								stopped: mode === "stopped",
							});
							moved.end({ result: { content: [{ type: "text", text: "again" }], details: {} }, isError: false });
						};
						// "early": the call ends before the turn reports its tool_execution_end.
						if (mode === "early") end();
						else ends.push(end);
						return { content: [{ type: "text", text: "moved" }], details: {} };
					});
				},
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		const events: Array<Record<string, unknown>> = [];
		harness.session.subscribe((event) => {
			if (event.type === "tool_execution_end" || event.type === "tool_execution_background_end") events.push({ ...event });
			if (event.type === "agent_end") events.push({ type: "agent_end" });
		});
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("job", { mode: "early" }),
					fauxToolCall("job", { mode: "stopped" }),
					fauxToolCall("job", { mode: "foreground" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		const [earlyId, stoppedId, foregroundId] = harness.session.messages.flatMap((m) =>
			m.role === "toolResult" ? [m.toolCallId] : [],
		);
		const seen = () =>
			events.map((e) =>
				e.type === "agent_end"
					? "agent_end"
					: `${e.type} ${e.toolCallId === earlyId ? "early" : e.toolCallId === stoppedId ? "stopped" : e.toolCallId === foregroundId ? "foreground" : "?"}`,
			);
		expect(seen()).toEqual([
			"tool_execution_end early",
			"tool_execution_background_end early",
			"tool_execution_end stopped",
			"tool_execution_end foreground",
			"agent_end",
		]);
		expect(events[0]).toMatchObject({ background: true, isError: false, result: { content: [{ text: "moved" }] } });
		expect(events[1]).toEqual({
			type: "tool_execution_background_end",
			toolCallId: earlyId,
			toolName: "job",
			result: { content: [{ type: "text", text: "early failed" }], details: {} },
			isError: true,
		});
		expect(events[2]).toMatchObject({ background: true });
		expect(events[3]).not.toHaveProperty("background");
		expect(extensionEnds).toEqual([true, true, undefined]);

		// After the run: the end comes when the call ends; a second end of the same call counts for nothing.
		for (const end of ends.splice(0)) end();
		expect(events.at(-1)).toEqual({
			type: "tool_execution_background_end",
			toolCallId: stoppedId,
			toolName: "job",
			result: { content: [{ type: "text", text: "stopped failed" }], details: {} },
			isError: true,
			stopped: true,
		});
		expect(events.filter((e) => e.type === "tool_execution_background_end")).toHaveLength(2);
	});

	it("a reload replaces the wrappers with the reloaded extension's", async () => {
		let generation = 0;
		const seen: number[] = [];
		const scratch = await createHarness();
		const settingsManager = SettingsManager.inMemory({});
		const resourceLoader = new DefaultResourceLoader({
			cwd: scratch.tempDir,
			agentDir: scratch.tempDir,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noContextFiles: true,
			extensionFactories: [
				(pi: ExtensionAPI) => {
					const mine = ++generation;
					pi.registerTool({
						name: "noop",
						label: "noop",
						description: "Nothing.",
						parameters: Type.Object({}),
						execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
					});
					pi.wrapToolExecution(async (execution) => {
						seen.push(mine);
						return execution.execute(execution.signal, execution.onUpdate);
					});
				},
			],
		});
		await resourceLoader.reload();
		scratch.cleanup();
		const harness = await createHarness({ resourceLoader });
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		const call = () => fauxAssistantMessage([fauxToolCall("noop", {})], { stopReason: "toolUse" });
		harness.setResponses([call(), fauxAssistantMessage("one")]);
		await harness.session.prompt("go");
		// reload() resets the API providers to the built-in ones; the faux one goes back, as an extension's would.
		const provider = getApiProvider(harness.faux.api);
		await harness.session.reload();
		if (!getApiProvider(harness.faux.api)) registerApiProvider(provider as never);
		harness.setResponses([call(), fauxAssistantMessage("two")]);
		await harness.session.prompt("again");
		expect(seen).toEqual([1, 2]);
		expect(generation).toBe(2);
	});
});
