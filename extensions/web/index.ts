// web_search and web_fetch through Anthropic's server tools, passed through by the gateway.
//
// Pi keeps no server-tool blocks (server_tool_use, *_tool_result, citations) in its messages,
// so the session model can't hold these tools itself. Like Claude Code's WebSearch, each call
// is its own small Messages request with the server tool; the tool returns the findings as text
// and reports the request's usage, so it counts in session cost and the harness metrics. This
// works whatever model the session runs on.
//
// web_fetch always fetches fresh (use_cache: false): Anthropic's fetch cache served a PDF months out
// of date. A PDF comes back as bytes; without a prompt its text is extracted locally (pdf.ts).
//
// Some documents are read on this machine instead (a local document): github.com through the GitHub
// API with the user's auth (github.ts), and pages the fetcher could not get or only a browser can
// read, over plain HTTP or rendered in the fabric browser (challenge.ts, browser.ts). They all take
// the same path: the text itself without a prompt, else an answer from a plain request to the model.

import { calculateCost } from "@earendil-works/pi-ai";
import { type ExtensionAPI, type ExtensionContext, truncateHead } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { RenderError, renderPage } from "./browser.ts";
import { browserNeeded, localFallback, plainDocument } from "./challenge.ts";
import { GitHubApiError, githubDocument, githubToken } from "./github.ts";
import { PdfTextError, pdfText } from "./pdf.ts";

export const WEB_MODEL = { provider: "anthropic", id: "claude-haiku-5-5" };
// Anthropic bills web search per request; tokens are billed as usual.
const SEARCH_REQUEST_COST = 10 / 1000;
const MAX_CONTINUATIONS = 4;
const MAX_FETCH_TOKENS = 100_000;
/** About MAX_FETCH_TOKENS of a local document's text, at roughly four characters a token. */
const MAX_LOCAL_CHARS = MAX_FETCH_TOKENS * 4;

/** Where a local document came from, how its Source line names that, and how the answer request introduces it. */
const LOCAL_SOURCES = {
	"github-api": { label: "GitHub API", intro: "read through the GitHub API" },
	http: { label: "fetched from this machine", intro: "fetched over plain HTTP from this machine" },
	browser: { label: "rendered in a browser", intro: "rendered in a browser" },
};

/** A document read on this machine instead of through Anthropic's fetcher. */
interface LocalDocument {
	url: string;
	text: string;
	source: keyof typeof LOCAL_SOURCES;
}

type Block = Record<string, any>;

export interface ServerToolReply {
	content: Block[];
	usage: { input: number; output: number; cacheRead: number; cacheWrite: number; searches: number };
}

/** One Messages request on the web model, with a server tool or none; it follows pause_turn continuations. */
async function messagesRequest(
	ctx: ExtensionContext,
	tool: Block | undefined,
	system: string,
	prompt: string,
	signal: AbortSignal | undefined,
): Promise<ServerToolReply> {
	const model = ctx.modelRegistry.find(WEB_MODEL.provider, WEB_MODEL.id);
	if (!model) throw new Error(`model ${WEB_MODEL.provider}/${WEB_MODEL.id} is not configured`);
	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
	if (!auth.ok) throw new Error(auth.error);
	const base = (auth.baseUrl ?? model.baseUrl).replace(/\/+$/, "");
	const messages: Block[] = [{ role: "user", content: prompt }];
	const reply: ServerToolReply = { content: [], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, searches: 0 } };
	// A long server-tool loop pauses the turn; sending the reply back resumes it.
	for (let attempt = 0; attempt <= MAX_CONTINUATIONS; attempt++) {
		const response = await fetch(`${base}/v1/messages`, {
			method: "POST",
			signal,
			headers: {
				"content-type": "application/json",
				"anthropic-version": "2023-06-01",
				...(auth.apiKey ? { "x-api-key": auth.apiKey } : {}),
				...(auth.headers as Record<string, string> | undefined),
			},
			body: JSON.stringify({ model: model.id, max_tokens: 4096, system, ...(tool ? { tools: [tool] } : {}), messages }),
		});
		const body = (await response.json()) as Block;
		if (!response.ok) throw new Error(`${tool?.name ?? "web model"} request failed: HTTP ${response.status} ${JSON.stringify(body.error ?? body).slice(0, 500)}`);
		reply.content.push(...body.content);
		const u = body.usage ?? {};
		reply.usage.input += u.input_tokens ?? 0;
		reply.usage.output += u.output_tokens ?? 0;
		reply.usage.cacheRead += u.cache_read_input_tokens ?? 0;
		reply.usage.cacheWrite += u.cache_creation_input_tokens ?? 0;
		reply.usage.searches += u.server_tool_use?.web_search_requests ?? 0;
		if (body.stop_reason !== "pause_turn") break;
		messages.push({ role: "assistant", content: body.content });
	}
	return reply;
}

/** Pi usage for the replies of one tool call, priced like the model plus the per-search fee. */
function piUsage(ctx: ExtensionContext, ...replies: ServerToolReply[]) {
	const model = ctx.modelRegistry.find(WEB_MODEL.provider, WEB_MODEL.id)!;
	const { searches, ...tokens } = replies.reduce(
		(sum, { usage }) => {
			for (const key of Object.keys(sum) as (keyof ServerToolReply["usage"])[]) sum[key] += usage[key];
			return sum;
		},
		{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, searches: 0 },
	);
	const usage = {
		...tokens,
		totalTokens: tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	calculateCost(model, usage);
	usage.cost.input += searches * SEARCH_REQUEST_COST;
	usage.cost.total += searches * SEARCH_REQUEST_COST;
	return usage;
}

const textOf = (content: Block[]) =>
	content
		.filter((b) => b.type === "text")
		.map((b) => b.text)
		.join("")
		.trim();

/** The search results and errors in a reply. */
export function searchResults(content: Block[]): { results: { title: string; url: string; age?: string }[]; errors: string[] } {
	const results: { title: string; url: string; age?: string }[] = [];
	const errors: string[] = [];
	for (const block of content) {
		if (block.type !== "web_search_tool_result") continue;
		if (Array.isArray(block.content)) {
			for (const r of block.content) if (r.type === "web_search_result") results.push({ title: r.title, url: r.url, age: r.page_age ?? undefined });
		} else if (block.content?.error_code) errors.push(block.content.error_code);
	}
	return { results, errors };
}

export function formatSearch(query: string, content: Block[]): { text: string; isError: boolean } {
	const { results, errors } = searchResults(content);
	const seen = new Set<string>();
	const sources = results.filter((r) => !seen.has(r.url) && seen.add(r.url));
	if (sources.length === 0) {
		return { text: `Web search for "${query}" found nothing${errors.length ? ` (${errors.join(", ")})` : ""}.`, isError: errors.length > 0 };
	}
	const list = sources.map((r) => `- ${r.title} — ${r.url}${r.age ? ` (${r.age})` : ""}`).join("\n");
	return { text: `${textOf(content)}\n\nSources:\n${list}`, isError: false };
}

/**
 * The fetched document, or the fetch error: `text` for a text document, `pdf` (base64) for a PDF.
 */
export function fetchedDocument(content: Block[]): { url?: string; text?: string; pdf?: string; error?: string } {
	for (const block of content) {
		if (block.type !== "web_fetch_tool_result") continue;
		const result = block.content ?? {};
		if (result.type === "web_fetch_tool_result_error" || result.error_code) return { error: result.error_code ?? "unknown error" };
		const source = result.content?.source ?? {};
		const pdf = source.type === "base64" && source.media_type === "application/pdf" ? source.data : undefined;
		return { url: result.url, text: source.type === "text" ? source.data : undefined, ...(pdf !== undefined ? { pdf } : {}) };
	}
	return { error: "the page was not fetched" };
}

const searchParameters = Type.Object({
	query: Type.String({ description: "What to search for." }),
	allowed_domains: Type.Optional(Type.Array(Type.String(), { description: "Only return results from these domains." })),
	blocked_domains: Type.Optional(Type.Array(Type.String(), { description: "Never return results from these domains." })),
});

const fetchParameters = Type.Object({
	url: Type.String({ description: "The http(s) URL to fetch. It must come from the user, an earlier search or fetch result, or a file in the workspace." }),
	prompt: Type.Optional(
		Type.String({
			description:
				"What to extract from the page; the answer quotes the page verbatim when the request asks for exact text. Omit it to get the page text itself (truncated if long).",
		}),
	),
});

const ANSWER_SYSTEM =
	"You read web pages for a coding agent. Answer the request from the page's content only, quoting code and exact values, and dates exactly as the document states them (including its own date, such as \"last updated\", when it has one). When the request asks for the exact, full or verbatim text of a part of the page, reproduce that part verbatim and complete, without summarizing or paraphrasing. Say so when the page doesn't answer it.";

/** The text of a document as a tool result: truncated, with how to read the rest. */
function documentText(text: string): string {
	const truncated = truncateHead(text);
	return truncated.truncated
		? `${truncated.content}\n\n[Truncated: showing ${truncated.outputLines} of ${truncated.totalLines} lines. For the rest, pass a prompt that names the part you need (asking for its verbatim text if you need the exact wording).]`
		: text;
}

/** What web_fetch reads on this machine with: a browser render and the GitHub token (tests pass their own). */
export interface WebDeps {
	render: typeof renderPage;
	githubToken: () => Promise<string | undefined>;
}

export default function web(pi: ExtensionAPI) {
	registerWeb(pi);
}

/** Registers web_search and web_fetch. */
export function registerWeb(pi: ExtensionAPI, deps: WebDeps = { render: renderPage, githubToken }) {
	pi.registerTool({
		name: "web_search",
		label: "Web search",
		description:
			"Search the web for current information: documentation, releases, error messages, known issues. Returns a short summary of what the results say and the source URLs. Use web_fetch to read a source in full.",
		promptSnippet: "Search the web; returns findings with source URLs",
		parameters: searchParameters,
		async execute(_id, params, signal, _onUpdate, ctx) {
			const tool = {
				type: "web_search_20250305",
				name: "web_search",
				max_uses: 3,
				...(params.allowed_domains?.length ? { allowed_domains: params.allowed_domains } : {}),
				...(params.blocked_domains?.length ? { blocked_domains: params.blocked_domains } : {}),
			};
			const reply = await messagesRequest(
				ctx,
				tool,
				"You search the web for a coding agent. Search for the query, then report what the results say about it: concrete facts, versions, dates and code, each with its source URL. Be concise. Do not answer from memory.",
				`Search the web for: ${params.query}`,
				signal,
			);
			const { text, isError } = formatSearch(params.query, reply.content);
			return { content: [{ type: "text", text }], details: searchResults(reply.content), usage: piUsage(ctx, reply), isError };
		},
	});

	pi.registerTool({
		name: "web_fetch",
		label: "Web fetch",
		description:
			"Fetch a web page or PDF by URL. Without a prompt, returns the page text itself: use that when you need exact wording (statutes, specs, code). With a prompt, returns an answer extracted from the page. Only fetches URLs that came from the user, a search or fetch result, or the workspace. GitHub repositories, files, directories, issues, pull requests, releases and commits are read through the GitHub API. A page behind a bot challenge or rendered only by JavaScript is rendered in a real browser.",
		promptSnippet: "Fetch a URL and read it or answer a question about it",
		parameters: fetchParameters,
		async execute(_id, params, signal, _onUpdate, ctx) {
			/** The result for a local document: its text, or the model's answer to the prompt from it. */
			const localResult = async (document: LocalDocument, replies: ServerToolReply[], details: Record<string, unknown> = {}) => {
				const source = LOCAL_SOURCES[document.source];
				let text = documentText(document.text);
				if (params.prompt) {
					const page = `The page ${document.url}, ${source.intro}:\n\n<page>\n${document.text.slice(0, MAX_LOCAL_CHARS)}\n</page>`;
					const reply = await messagesRequest(ctx, undefined, ANSWER_SYSTEM, `${page}\n\nRequest: ${params.prompt}`, signal);
					replies = [...replies, reply];
					text = `${textOf(reply.content)}\n\nSource: ${document.url} (${source.label})`;
				}
				return { content: [{ type: "text" as const, text }], details: { url: document.url, source: document.source, ...details }, usage: piUsage(ctx, ...replies) };
			};

			// The GitHub API first; when it fails, the fetch below still may get the page, and the error is kept for the result.
			let githubError: string | undefined;
			try {
				const text = await githubDocument(params.url, deps.githubToken, signal);
				if (text !== undefined) return await localResult({ url: params.url, text, source: "github-api" }, []);
			} catch (error) {
				if (!(error instanceof GitHubApiError)) throw error;
				githubError = error.message;
			}
			const github = githubError ? { githubError } : {};

			// use_cache: false (from web_fetch_20260309) bypasses Anthropic's fetch cache, which served stale copies.
			// That version also lets the model call the fetch from code execution (dynamic filtering), which
			// returns no document block; allowed_callers: direct keeps it a plain fetch whose result we read.
			const tool = {
				type: "web_fetch_20260309",
				name: "web_fetch",
				max_uses: 2,
				max_content_tokens: MAX_FETCH_TOKENS,
				use_cache: false,
				allowed_callers: ["direct"],
			};
			const replies = [
				await messagesRequest(
					ctx,
					tool,
					params.prompt ? ANSWER_SYSTEM.replace("Answer the request", "Fetch the URL, then answer the request") : "Fetch the URL. Then reply with only: done.",
					params.prompt ? `Fetch ${params.url}\n\nRequest: ${params.prompt}` : `Fetch ${params.url}`,
					signal,
				),
			];
			const document = fetchedDocument(replies[0].content);
			const url = document.url ?? params.url;
			const fallback = await localFallback(url, document, signal);
			if (fallback) {
				const details = { reason: fallback.reason, ...github };
				const plain = plainDocument(fallback);
				if (plain) return localResult({ ...plain, source: "http" }, replies, details);
				let page: Awaited<ReturnType<typeof renderPage>>;
				try {
					page = await deps.render(url, signal);
				} catch (error) {
					if (signal?.aborted) throw error;
					const failure = { message: (error as Error).message, tabOpen: error instanceof RenderError && error.tabOpen };
					const text = browserNeeded(url, fallback, failure, pi.getAllTools().map((tool) => tool.name));
					return { content: [{ type: "text", text }], details: { url, ...details, render: failure }, usage: piUsage(ctx, ...replies), isError: true };
				}
				return localResult({ url: page.url, text: page.title ? `# ${page.title}\n\n${page.text}` : page.text, source: "browser" }, replies, details);
			}
			const usage = piUsage(ctx, ...replies);
			if (document.error) {
				const text = `Could not fetch ${params.url}: ${document.error}${githubError ? `. The GitHub API failed too: ${githubError}` : ""}`;
				return { content: [{ type: "text", text }], details: { ...document, ...github }, usage, isError: true };
			}
			const details = { url, source: "anthropic", ...github };
			// With a prompt the model already answered from the fetched PDF itself; without one, its text is the result.
			if (!params.prompt && document.pdf !== undefined) {
				try {
					document.text = await pdfText(Buffer.from(document.pdf, "base64"), signal);
				} catch (error) {
					if (!(error instanceof PdfTextError)) throw error;
					const text = `Could not extract the text of the PDF ${url}: ${error.message}. Pass a prompt to have the model read the PDF instead.`;
					return { content: [{ type: "text", text }], details: { ...details, pdf: true }, usage, isError: true };
				}
				if (!document.text) {
					const text = `The PDF ${url} has no text layer (a scanned document?). Pass a prompt to have the model read its pages.`;
					return { content: [{ type: "text", text }], details: { ...details, pdf: true }, usage };
				}
			}
			let text: string;
			if (params.prompt) text = `${textOf(replies[0].content)}\n\nSource: ${url}`;
			else if (document.text === undefined) text = `${url} is not a text document; pass a prompt to read it.`;
			else text = documentText(document.text);
			return { content: [{ type: "text", text }], details: { ...details, ...(document.pdf !== undefined ? { pdf: true } : {}) }, usage };
		},
	});
}
