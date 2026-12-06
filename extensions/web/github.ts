// web_fetch reads github.com through the GitHub API with the user's own auth. Anthropic's fetcher
// runs on shared IPs that github.com often answers with 429, and its text of a repository page is
// the HTML chrome around the content. The API returns the facts themselves: a repository's
// numbers and README, a file's exact bytes, an issue or pull request with all its comments.
// URLs the API path does not cover, and API failures, go through the normal fetch path.

import { execFile } from "node:child_process";

const API = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 30_000;
const TOKEN_TIMEOUT_MS = 10_000;
/** Most comments, review comments, files and list entries read per document. */
const MAX_ITEMS = 300;
const LIST_PAGE = 50;
/** GitHub answers expensive requests (deep history pages) with a 429 or 5xx under load; one retry after this long usually gets through. */
const RETRY_DELAY_MS = 1_500;
/** Bytes checked for a NUL to call a file binary, like git does. */
const BINARY_PROBE_BYTES = 8000;

/** First path segments of github.com that are site pages, not owners. */
const RESERVED_OWNERS = new Set(
	"about account apps codespaces collections contact copilot customer-stories dashboard enterprise events explore features issues join login logout marketplace new notifications organizations orgs pricing pulls readme search security settings signup site solutions sponsors stars team topics trending users watching".split(
		" ",
	),
);
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
const REPO = /^[A-Za-z0-9._-]+$/;

/** What a github.com URL shows, as far as the API path covers it. `refPath` is the ref and path still joined: a ref may hold slashes. */
export type GitHubTarget = { owner: string; repo: string } & (
	| { kind: "repo" }
	| { kind: "contents"; refPath: string[] }
	| { kind: "issue"; number: number }
	| { kind: "search"; type: "issue" | "pr"; query?: string }
	| { kind: "releases"; tag?: string }
	| { kind: "commits"; refPath: string[] }
	| { kind: "commit"; sha: string }
);

/** The target of a github.com or raw.githubusercontent.com URL, or undefined for any other URL. */
export function parseGitHubUrl(input: string): GitHubTarget | undefined {
	let url: URL;
	try {
		url = new URL(input);
	} catch {
		return undefined;
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
	let segments: string[];
	try {
		segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
	} catch {
		return undefined;
	}
	const [owner, rawRepo, ...rest] = segments;
	const repo = rawRepo?.replace(/\.git$/, "");
	if (!owner || !repo || !OWNER.test(owner) || !REPO.test(repo) || repo === "." || repo === "..") return undefined;
	const base = { owner, repo };
	const host = url.hostname.toLowerCase();
	if (host === "raw.githubusercontent.com") return rest.length ? { ...base, kind: "contents", refPath: withoutRefsPrefix(rest) } : undefined;
	if (host !== "github.com" && host !== "www.github.com") return undefined;
	if (RESERVED_OWNERS.has(owner.toLowerCase())) return undefined;
	const [section, ...more] = rest;
	switch (section) {
		case undefined:
			return { ...base, kind: "repo" };
		case "blob":
		case "tree":
		case "raw":
			return more.length ? { ...base, kind: "contents", refPath: withoutRefsPrefix(more) } : undefined;
		case "issues":
		case "pull":
			if (more.length === 0 && section === "issues") return { ...base, kind: "search", type: "issue", query: url.searchParams.get("q") ?? undefined };
			return /^[1-9]\d*$/.test(more[0] ?? "") ? { ...base, kind: "issue", number: Number(more[0]) } : undefined;
		case "pulls":
			return more.length === 0 ? { ...base, kind: "search", type: "pr", query: url.searchParams.get("q") ?? undefined } : undefined;
		case "releases":
			if (more.length === 0) return { ...base, kind: "releases" };
			if (more[0] === "latest" && more.length === 1) return { ...base, kind: "releases", tag: "latest" };
			return more[0] === "tag" && more.length > 1 ? { ...base, kind: "releases", tag: more.slice(1).join("/") } : undefined;
		case "commits":
			return { ...base, kind: "commits", refPath: withoutRefsPrefix(more) };
		case "commit":
			return more.length === 1 && /^[0-9a-f]{4,40}$/i.test(more[0]) ? { ...base, kind: "commit", sha: more[0] } : undefined;
		default:
			return undefined;
	}
}

/** raw.githubusercontent.com spells a branch refs/heads/<name>; the API takes the plain name. */
const withoutRefsPrefix = (segments: string[]) => (segments[0] === "refs" && (segments[1] === "heads" || segments[1] === "tags") ? segments.slice(2) : segments);

/** The token `gh` is logged in with on github.com, or undefined without gh or a login. */
function ghAuthToken(): Promise<string | undefined> {
	return new Promise((resolve) => {
		execFile(process.env.GH_BIN ?? "gh", ["auth", "token", "--hostname", "github.com"], { timeout: TOKEN_TIMEOUT_MS }, (error, stdout) =>
			resolve(error ? undefined : stdout.trim() || undefined),
		);
	});
}

/** The GitHub token: GH_TOKEN, else GITHUB_TOKEN, else gh's login; looked up once and kept for the process. */
export function tokenSource(env: NodeJS.ProcessEnv = process.env, gh: () => Promise<string | undefined> = ghAuthToken): () => Promise<string | undefined> {
	let token: Promise<string | undefined> | undefined;
	return () => (token ??= (async () => env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim() || (await gh()))());
}

export const githubToken = tokenSource();

/** A GitHub API request that failed: an HTTP error, a GraphQL error, or no answer. */
export class GitHubApiError extends Error {
	readonly status: number | undefined;
	constructor(message: string, status?: number) {
		super(message);
		this.status = status;
	}
}

type Json = Record<string, any>;

/** The GitHub REST and GraphQL APIs with one token, for one tool call. */
class GitHubApi {
	readonly #token: string;
	readonly #signal: AbortSignal | undefined;

	constructor(token: string, signal?: AbortSignal) {
		this.#token = token;
		this.#signal = signal;
	}

	async request(path: string, init: { accept?: string; method?: string; body?: string } = {}, retry = true): Promise<Response> {
		const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
		let response: Response;
		try {
			response = await fetch(path.startsWith("https://") ? path : `${API}${path}`, {
				method: init.method ?? "GET",
				body: init.body,
				signal: this.#signal ? AbortSignal.any([this.#signal, timeout]) : timeout,
				headers: {
					accept: init.accept ?? "application/vnd.github+json",
					authorization: `Bearer ${this.#token}`,
					"x-github-api-version": "2022-11-28",
					"user-agent": "pi-harness-web-fetch",
					...(init.body ? { "content-type": "application/json" } : {}),
				},
			});
		} catch (error) {
			if (this.#signal?.aborted) throw error;
			throw new GitHubApiError(`${init.method ?? "GET"} ${path}: ${(error as Error).message}`);
		}
		if (response.ok) return response;
		const limited = response.headers.get("x-ratelimit-remaining") === "0";
		if (retry && !limited && (response.status === 429 || response.status >= 500)) {
			await response.body?.cancel();
			await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
			this.#signal?.throwIfAborted();
			return this.request(path, init, false);
		}
		const body = await response.text();
		let message = body.slice(0, 300);
		try {
			message = (JSON.parse(body) as Json).message ?? message;
		} catch {}
		const reset = Number(response.headers.get("x-ratelimit-reset"));
		const hint = limited && reset ? ` (rate limit exhausted until ${new Date(reset * 1000).toISOString()})` : "";
		throw new GitHubApiError(`${init.method ?? "GET"} ${path}: HTTP ${response.status} ${message}${hint}`, response.status);
	}

	async json<T = Json>(path: string): Promise<T> {
		return (await (await this.request(path)).json()) as T;
	}

	async text(path: string): Promise<string> {
		return (await this.request(path, { accept: "application/vnd.github.raw" })).text();
	}

	async graphql<T = Json>(query: string, variables: Json): Promise<T> {
		const reply = (await (await this.request("/graphql", { method: "POST", body: JSON.stringify({ query, variables }) })).json()) as Json;
		if (reply.errors?.length) throw new GitHubApiError(`GraphQL: ${reply.errors.map((e: Json) => e.message).join("; ")}`, reply.errors[0].type === "NOT_FOUND" ? 404 : undefined);
		return reply.data as T;
	}

	/** The items of a paginated list, following its Link header up to `limit` items. */
	async list<T = Json>(path: string, limit = MAX_ITEMS): Promise<T[]> {
		const items: T[] = [];
		let next: string | undefined = `${path}${path.includes("?") ? "&" : "?"}per_page=${Math.min(100, limit)}`;
		while (next && items.length < limit) {
			const response = await this.request(next);
			items.push(...((await response.json()) as T[]));
			next = linkPage(response.headers.get("link"), "next");
		}
		return items.slice(0, limit);
	}

	/** The number of items in a list: one item per page, so its last page's number. */
	async count(path: string): Promise<number> {
		const response = await this.request(`${path}${path.includes("?") ? "&" : "?"}per_page=1`);
		const last = linkPage(response.headers.get("link"), "last");
		if (last) return Number(new URL(last).searchParams.get("page"));
		return response.status === 204 ? 0 : ((await response.json()) as unknown[]).length;
	}
}

/** The URL of a Link header's page with that relation. */
export const linkPage = (link: string | null, rel: string) => link?.match(new RegExp(`<([^>]+)>;\\s*rel="${rel}"`))?.[1];

/**
 * The document for a GitHub URL read through the API, or undefined when the API path does not
 * cover the URL or no token is available. An API failure throws GitHubApiError.
 */
export async function githubDocument(url: string, token: () => Promise<string | undefined>, signal?: AbortSignal): Promise<string | undefined> {
	const target = parseGitHubUrl(url);
	if (!target) return undefined;
	const auth = await token();
	return auth ? targetDocument(new GitHubApi(auth, signal), target) : undefined;
}

/** One document for the target; the API errors of parts it can do without become notes in it. */
async function targetDocument(api: GitHubApi, target: GitHubTarget): Promise<string> {
	const repoPath = `/repos/${target.owner}/${target.repo}`;
	switch (target.kind) {
		case "repo":
			return repoDocument(api, target.owner, target.repo);
		case "contents": {
			const { ref, path } = await splitRef(api, repoPath, target.refPath);
			return contentsDocument(api, repoPath, `${target.owner}/${target.repo}`, ref, path);
		}
		case "issue":
			return issueDocument(api, repoPath, target.number);
		case "search":
			return searchDocument(api, `${target.owner}/${target.repo}`, target.type, target.query);
		case "releases":
			return releasesDocument(api, repoPath, `${target.owner}/${target.repo}`, target.tag);
		case "commits": {
			const { ref, path } = target.refPath.length ? await splitRef(api, repoPath, target.refPath) : { ref: undefined, path: "" };
			return commitsDocument(api, repoPath, `${target.owner}/${target.repo}`, ref, path);
		}
		case "commit":
			return commitDocument(api, repoPath, `${target.owner}/${target.repo}`, target.sha);
	}
}

/**
 * The ref and path in `<ref>/<path>` segments. A branch or tag may hold slashes (`release/1.0`),
 * so the longest branch or tag that the segments start with is the ref; otherwise the first
 * segment (a commit SHA, or a ref the API resolves itself).
 */
async function splitRef(api: GitHubApi, repoPath: string, segments: string[]): Promise<{ ref: string; path: string }> {
	if (segments.length <= 1) return { ref: segments[0] ?? "HEAD", path: "" };
	const joined = segments.join("/");
	const refs = await Promise.all(
		["heads", "tags"].map((space) => api.json<{ ref: string }[]>(`${repoPath}/git/matching-refs/${space}/${encodeURIComponent(segments[0])}`)),
	);
	const names = refs.flat().map((r) => r.ref.replace(/^refs\/(heads|tags)\//, ""));
	const ref = names.filter((name) => joined === name || joined.startsWith(`${name}/`)).sort((a, b) => b.length - a.length)[0] ?? segments[0];
	return { ref, path: joined.slice(ref.length + 1) };
}

const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");
/** An ISO timestamp as `2026-11-18 02:09 UTC`. */
export const when = (iso: string | null | undefined) => (iso ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : "unknown");
const count = (n: number) => n.toLocaleString("en-US");
const user = (u: Json | null | undefined) => (u?.login ? `@${u.login}` : "ghost");
const bytes = (n: number) => (n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`);
const firstLine = (message: string) => message.split("\n")[0];
const fields = (entries: [string, string | number | false | null | undefined][]) =>
	entries
		.filter(([, value]) => value !== undefined && value !== null && value !== false && value !== "")
		.map(([label, value]) => `- ${label}: ${value}`)
		.join("\n");
/** Content in a code fence longer than any backtick run inside it. */
export const fenced = (content: string, info = "") => {
	const fence = "`".repeat(Math.max(3, ...[...content.matchAll(/`+/g)].map((m) => m[0].length + 1)));
	return `${fence}${info}\n${content.replace(/\n$/, "")}\n${fence}`;
};
/** A part of a document that may fail on its own: its value, or a note with the error. */
async function optional<T>(part: Promise<T>): Promise<T | GitHubApiError> {
	try {
		return await part;
	} catch (error) {
		if (error instanceof GitHubApiError) return error;
		throw error;
	}
}

const REPO_QUERY = `query($owner: String!, $name: String!) {
	repository(owner: $owner, name: $name) {
		nameWithOwner url description homepageUrl createdAt pushedAt
		isArchived isFork isPrivate isTemplate parent { nameWithOwner }
		stargazerCount forkCount watchers { totalCount }
		issues(states: OPEN) { totalCount }
		pullRequests(states: OPEN) { totalCount }
		licenseInfo { name spdxId }
		repositoryTopics(first: 30) { nodes { topic { name } } }
		primaryLanguage { name }
		languages(first: 20, orderBy: { field: SIZE, direction: DESC }) { totalSize edges { size node { name } } }
		defaultBranchRef { name target { ... on Commit { history { totalCount } } } }
		latestRelease { name tagName publishedAt url }
	}
}`;

async function repoDocument(api: GitHubApi, owner: string, name: string): Promise<string> {
	const repoPath = `/repos/${owner}/${name}`;
	const info = api.graphql<{ repository: Json | null }>(REPO_QUERY, { owner, name }).then(({ repository }) => {
		if (!repository) throw new GitHubApiError(`GraphQL: no repository ${owner}/${name}`, 404);
		return repository;
	});
	// The oldest commit is the last page of the default branch's history, one commit a page.
	const firstCommit = info.then((repo) => {
		const branch = repo.defaultBranchRef;
		const total = branch?.target?.history?.totalCount ?? 0;
		return total ? api.json<Json[]>(`${repoPath}/commits?sha=${encodeURIComponent(branch.name)}&per_page=1&page=${total}`).then((list) => list[0]) : undefined;
	});
	const [repo, first, contributors, readme] = await Promise.all([
		info,
		optional(firstCommit),
		optional(api.count(`${repoPath}/contributors?anon=1`)),
		optional(api.text(`${repoPath}/readme`)),
	]);
	const branch = repo.defaultBranchRef;
	const languages = (repo.languages.edges as Json[])
		.map((edge) => {
			const share = (100 * edge.size) / repo.languages.totalSize;
			return `${edge.node.name} ${share < 0.1 ? "<0.1" : share.toFixed(1)}%`;
		})
		.join(", ");
	const release = repo.latestRelease;
	const head = [
		`# ${repo.nameWithOwner}`,
		repo.description,
		fields([
			["URL", repo.url],
			["Homepage", repo.homepageUrl],
			["Topics", (repo.repositoryTopics.nodes as Json[]).map((n) => n.topic.name).join(", ")],
			["License", repo.licenseInfo && `${repo.licenseInfo.name}${repo.licenseInfo.spdxId && repo.licenseInfo.spdxId !== "NOASSERTION" ? ` (${repo.licenseInfo.spdxId})` : ""}`],
			["Stars", count(repo.stargazerCount)],
			["Forks", count(repo.forkCount)],
			["Watchers", count(repo.watchers.totalCount)],
			["Open issues", count(repo.issues.totalCount)],
			["Open pull requests", count(repo.pullRequests.totalCount)],
			["Created", when(repo.createdAt)],
			["Last push", when(repo.pushedAt)],
			["Archived", repo.isArchived ? "yes" : "no"],
			["Fork", repo.isFork ? `yes, of ${repo.parent?.nameWithOwner ?? "a repository not visible"}` : "no"],
			["Private", repo.isPrivate && "yes"],
			["Template", repo.isTemplate && "yes"],
			["Default branch", branch?.name ?? "none (empty repository)"],
			["Primary language", repo.primaryLanguage?.name],
			["Languages", languages],
			["Commits on the default branch", branch && count(branch.target.history.totalCount)],
			["Contributors", contributors instanceof GitHubApiError ? `unknown (${contributors.message})` : count(contributors)],
			[
				"First commit",
				first instanceof GitHubApiError ? `unknown (${first.message})` : first && `${when(first.commit.author?.date)} ${first.sha.slice(0, 7)} "${firstLine(first.commit.message)}"`,
			],
			["Latest release", release && `${release.tagName}${release.name && release.name !== release.tagName ? ` "${release.name}"` : ""}, ${when(release.publishedAt)} — ${release.url}`],
		]),
	];
	const readmeText =
		readme instanceof GitHubApiError ? (readme.status === 404 ? "No README." : `The README could not be read: ${readme.message}`) : readme.trim();
	return `${head.filter(Boolean).join("\n\n")}\n\n## README\n\n${readmeText}\n`;
}

async function contentsDocument(api: GitHubApi, repoPath: string, repoName: string, ref: string, path: string): Promise<string> {
	const contents = await api.json<Json | Json[]>(`${repoPath}/contents/${encodePath(path)}?ref=${encodeURIComponent(ref)}`);
	const where = `${repoName} at ${ref}`;
	if (Array.isArray(contents)) {
		const entries = [...contents].sort((a, b) => Number(b.type === "dir") - Number(a.type === "dir") || a.name.localeCompare(b.name));
		const lines = entries.map((e) =>
			e.type === "dir" ? `- ${e.name}/` : e.type === "submodule" ? `- ${e.name} (submodule)` : e.type === "symlink" ? `- ${e.name} (symlink)` : `- ${e.name} (${bytes(e.size)})`,
		);
		return `# ${path || "/"} (${where})\n\n${entries.length} entries:\n\n${lines.join("\n")}\n`;
	}
	const title = `# ${path} (${where})`;
	if (contents.type === "symlink") return `${title}\n\nA symlink to ${contents.target}.\n`;
	if (contents.type === "submodule") return `${title}\n\nA submodule: ${contents.submodule_git_url} at ${contents.sha}.\n`;
	// Files over 1 MB come without content in the JSON; the raw media type returns them (up to 100 MB).
	const data =
		contents.encoding === "base64"
			? Buffer.from(contents.content, "base64")
			: Buffer.from(await (await api.request(`${repoPath}/contents/${encodePath(path)}?ref=${encodeURIComponent(ref)}`, { accept: "application/vnd.github.raw" })).arrayBuffer());
	if (data.subarray(0, BINARY_PROBE_BYTES).includes(0)) return `${title}\n\nA binary file of ${bytes(data.length)}: ${contents.download_url}\n`;
	const text = data.toString("utf8");
	const extension = path.includes(".") ? path.slice(path.lastIndexOf(".") + 1) : "";
	return `${title}\n\n${text.split("\n").length} lines, ${bytes(data.length)}.\n\n${fenced(text, extension)}\n`;
}

const labelsOf = (labels: Json[]) => labels.map((l) => (typeof l === "string" ? l : l.name)).join(", ");

async function issueDocument(api: GitHubApi, repoPath: string, number: number): Promise<string> {
	const [issue, comments] = await Promise.all([api.json(`${repoPath}/issues/${number}`), optional(api.list(`${repoPath}/issues/${number}/comments`))]);
	const pull = issue.pull_request
		? await Promise.all([
				api.json(`${repoPath}/pulls/${number}`),
				optional(api.list(`${repoPath}/pulls/${number}/reviews`)),
				optional(api.list(`${repoPath}/pulls/${number}/comments`)),
				optional(api.list(`${repoPath}/pulls/${number}/files`)),
			])
		: undefined;
	const state = pull?.[0].merged_at ? "merged" : `${issue.state}${issue.state_reason ? ` (${issue.state_reason.replace(/_/g, " ")})` : ""}`;
	const head = [
		`# ${pull ? "Pull request" : "Issue"} #${number}: ${issue.title}`,
		fields([
			["URL", issue.html_url],
			["State", `${state}${pull?.[0].draft ? ", draft" : ""}`],
			["Author", user(issue.user)],
			["Created", when(issue.created_at)],
			["Updated", when(issue.updated_at)],
			["Closed", issue.closed_at && `${when(issue.closed_at)}${issue.closed_by ? ` by ${user(issue.closed_by)}` : ""}`],
			["Labels", labelsOf(issue.labels)],
			["Assignees", (issue.assignees as Json[]).map(user).join(", ")],
			["Milestone", issue.milestone?.title],
			["Reactions", issue.reactions?.total_count || undefined],
			["Comments", count(issue.comments)],
			...(pull ? pullFields(pull[0]) : []),
		]),
		issue.body?.trim() || "No description.",
	];
	const sections = [section("Comments", comments, (c) => `### ${user(c.user)} · ${when(c.created_at)}\n\n${c.body?.trim() ?? ""}`, issue.comments)];
	if (pull) {
		const [pr, reviews, reviewComments, files] = pull;
		sections.push(
			section(
				"Reviews",
				reviews instanceof GitHubApiError ? reviews : reviews.filter((r) => r.state !== "PENDING"),
				(r) => `- ${user(r.user)}: ${r.state.toLowerCase().replace(/_/g, " ")}, ${when(r.submitted_at)}${r.body?.trim() ? `\n\n${r.body.trim()}` : ""}`,
			),
			section(
				"Review comments",
				reviewComments,
				(c) => `### ${user(c.user)} on ${c.path}${(c.line ?? c.original_line) ? `:${c.line ?? c.original_line}` : ""} · ${when(c.created_at)}${c.in_reply_to_id ? " (reply)" : ""}\n\n${c.body?.trim() ?? ""}`,
			),
			section("Changed files", files, (f) => `- ${fileChange(f)}`, pr.changed_files),
		);
	}
	return `${head.join("\n\n")}\n\n${sections.join("\n\n")}\n`;
}

/** A changed file of a pull request or commit: its path, status and line counts. */
const fileChange = (f: Json) => `${f.filename}${f.previous_filename ? ` (from ${f.previous_filename})` : ""}: ${f.status}, +${f.additions} −${f.deletions}`;

function pullFields(pr: Json): [string, string | number | undefined][] {
	const merge = pr.merged_at
		? `merged ${when(pr.merged_at)} by ${user(pr.merged_by)}`
		: pr.state === "closed"
			? "closed without merging"
			: `${pr.mergeable === null ? "mergeability not computed yet" : pr.mergeable ? "mergeable" : "has conflicts"} (${pr.mergeable_state})`;
	return [
		["Branches", `${pr.base.label} ← ${pr.head.label}`],
		["Merge state", merge],
		["Changes", `${pr.commits} commits, +${pr.additions} −${pr.deletions} in ${pr.changed_files} files`],
		["Requested reviewers", (pr.requested_reviewers as Json[]).map(user).join(", ") || undefined],
	];
}

/** A `## title (count)` section listing items, saying when only the first ones are shown, or why they could not be read. */
function section<T>(title: string, items: T[] | GitHubApiError, format: (item: T) => string, total?: number): string {
	if (items instanceof GitHubApiError) return `## ${title}${total === undefined ? "" : ` (${total})`}\n\nCould not be read: ${items.message}`;
	const all = total ?? items.length;
	const more = all > items.length ? `\n\nShowing the first ${items.length} of ${all}.` : "";
	return `## ${title} (${all})\n\n${items.length ? items.map(format).join("\n\n") : "None."}${more}`;
}

async function searchDocument(api: GitHubApi, repoName: string, type: "issue" | "pr", query: string | undefined): Promise<string> {
	// The web UI's default list is the open ones; its `q` holds the same qualifiers the search API takes.
	const own = query?.trim() || "is:open";
	const typed = /\bis:(issue|pr|pull-request)\b|\btype:(issue|pr)\b/.test(own) ? own : `is:${type} ${own}`;
	const q = `repo:${repoName} ${typed}`;
	const result = await api.json(`/search/issues?q=${encodeURIComponent(q)}&sort=created&order=desc&per_page=${LIST_PAGE}`);
	const items = (result.items as Json[]).map(
		(i) =>
			`- #${i.number} ${i.title} — ${i.pull_request?.merged_at ? "merged" : i.state}, ${user(i.user)}, created ${when(i.created_at)}, updated ${when(i.updated_at)}, comments: ${i.comments}${i.labels.length ? `, labels: ${labelsOf(i.labels)}` : ""}`,
	);
	return `# ${type === "pr" ? "Pull requests" : "Issues"} in ${repoName}: ${typed}\n\n${count(result.total_count)} found, newest first${result.total_count > items.length ? `; showing ${items.length}` : ""}.\n\n${items.join("\n")}\n`;
}

const releaseText = (r: Json) =>
	`## ${r.tag_name}${r.name && r.name !== r.tag_name ? `: ${r.name}` : ""}\n\n${fields([
		["Published", when(r.published_at ?? r.created_at)],
		["Author", user(r.author)],
		["Prerelease", r.prerelease && "yes"],
		["Draft", r.draft && "yes"],
		["URL", r.html_url],
		["Assets", (r.assets as Json[]).map((a) => `${a.name} (${bytes(a.size)})`).join(", ")],
	])}\n\n${r.body?.trim() || "No release notes."}`;

async function releasesDocument(api: GitHubApi, repoPath: string, repoName: string, tag: string | undefined): Promise<string> {
	if (tag) {
		const release = await api.json(tag === "latest" ? `${repoPath}/releases/latest` : `${repoPath}/releases/tags/${encodeURIComponent(tag)}`);
		return `# Release of ${repoName}\n\n${releaseText(release)}\n`;
	}
	const releases = await api.list(`${repoPath}/releases`, 20);
	return `# Releases of ${repoName}, newest first\n\n${releases.length ? releases.map(releaseText).join("\n\n") : "No releases."}\n`;
}

async function commitsDocument(api: GitHubApi, repoPath: string, repoName: string, ref: string | undefined, path: string): Promise<string> {
	const query = [ref && `sha=${encodeURIComponent(ref)}`, path && `path=${encodeURIComponent(path)}`].filter(Boolean).join("&");
	const commits = await api.list(`${repoPath}/commits${query ? `?${query}` : ""}`, LIST_PAGE);
	const lines = commits.map((c) => `- ${c.sha.slice(0, 7)} ${when(c.commit.author?.date)} ${c.author ? user(c.author) : (c.commit.author?.name ?? "unknown")}: ${firstLine(c.commit.message)}`);
	return `# Commits of ${repoName} on ${ref ?? "the default branch"}${path ? `, touching ${path}` : ""}, newest first\n\n${lines.length ? lines.join("\n") : "No commits."}${commits.length === LIST_PAGE ? `\n\nShowing the latest ${LIST_PAGE}.` : ""}\n`;
}

async function commitDocument(api: GitHubApi, repoPath: string, repoName: string, sha: string): Promise<string> {
	const c = await api.json(`${repoPath}/commits/${sha}`);
	const person = (who: Json | null, git: Json) => `${git.name} <${git.email}>${who?.login ? ` (${user(who)})` : ""}, ${when(git.date)}`;
	const files = c.files as Json[];
	// The file list comes before the patches, so a truncated result still shows every changed file.
	const patches = files.filter((f) => f.patch).map((f) => `### ${f.filename}\n\n${fenced(f.patch, "diff")}`);
	return `# Commit ${c.sha} in ${repoName}\n\n${fields([
		["URL", c.html_url],
		["Author", person(c.author, c.commit.author)],
		["Committer", person(c.committer, c.commit.committer)],
		["Parents", (c.parents as Json[]).map((p) => p.sha.slice(0, 7)).join(", ")],
		["Changes", `+${count(c.stats.additions)} −${count(c.stats.deletions)}`],
	])}\n\n${fenced(c.commit.message)}\n\n${section("Files", files, (f) => `- ${fileChange(f)}`)}\n\n## Diff\n\n${patches.join("\n\n") || "No text changes."}\n`;
}
