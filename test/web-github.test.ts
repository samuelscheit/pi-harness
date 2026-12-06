import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { fenced, GitHubApiError, githubDocument, linkPage, parseGitHubUrl, tokenSource, when } from "../extensions/web/github.ts";

test("parses each github.com URL the API path covers", () => {
	const repo = { owner: "o", repo: "r" };
	const cases: [string, object][] = [
		["https://github.com/o/r", { ...repo, kind: "repo" }],
		["https://github.com/o/r/", { ...repo, kind: "repo" }],
		["https://github.com/o/r.git", { ...repo, kind: "repo" }],
		["https://github.com/o/r#readme", { ...repo, kind: "repo" }],
		["https://github.com/o/r?tab=readme-ov-file", { ...repo, kind: "repo" }],
		["http://www.GitHub.com/O-x/r.js", { owner: "O-x", repo: "r.js", kind: "repo" }],
		["https://github.com/o/r/blob/release/1.0/src/a.ts", { ...repo, kind: "contents", refPath: ["release", "1.0", "src", "a.ts"] }],
		["https://github.com/o/r/blob/main/docs/my%20file.md#L3", { ...repo, kind: "contents", refPath: ["main", "docs", "my file.md"] }],
		["https://github.com/o/r/tree/main", { ...repo, kind: "contents", refPath: ["main"] }],
		["https://github.com/o/r/tree/feat/x/src/", { ...repo, kind: "contents", refPath: ["feat", "x", "src"] }],
		["https://github.com/o/r/raw/main/a.bin", { ...repo, kind: "contents", refPath: ["main", "a.bin"] }],
		["https://raw.githubusercontent.com/o/r/main/a.md", { ...repo, kind: "contents", refPath: ["main", "a.md"] }],
		["https://raw.githubusercontent.com/o/r/refs/heads/feat/x/a.md", { ...repo, kind: "contents", refPath: ["feat", "x", "a.md"] }],
		["https://raw.githubusercontent.com/o/r/refs/tags/v1/a.md", { ...repo, kind: "contents", refPath: ["v1", "a.md"] }],
		["https://github.com/o/r/issues/12", { ...repo, kind: "issue", number: 12 }],
		["https://github.com/o/r/issues/12#issuecomment-1", { ...repo, kind: "issue", number: 12 }],
		["https://github.com/o/r/pull/34", { ...repo, kind: "issue", number: 34 }],
		["https://github.com/o/r/pull/34/files", { ...repo, kind: "issue", number: 34 }],
		["https://github.com/o/r/issues", { ...repo, kind: "search", type: "issue", query: undefined }],
		["https://github.com/o/r/issues?q=label%3Abug+is%3Aclosed", { ...repo, kind: "search", type: "issue", query: "label:bug is:closed" }],
		["https://github.com/o/r/pulls", { ...repo, kind: "search", type: "pr", query: undefined }],
		["https://github.com/o/r/releases", { ...repo, kind: "releases" }],
		["https://github.com/o/r/releases/latest", { ...repo, kind: "releases", tag: "latest" }],
		["https://github.com/o/r/releases/tag/v1/beta", { ...repo, kind: "releases", tag: "v1/beta" }],
		["https://github.com/o/r/commits", { ...repo, kind: "commits", refPath: [] }],
		["https://github.com/o/r/commits/feature/x/src", { ...repo, kind: "commits", refPath: ["feature", "x", "src"] }],
		["https://github.com/o/r/commit/0123abcD", { ...repo, kind: "commit", sha: "0123abcD" }],
	];
	for (const [url, target] of cases) assert.deepEqual(parseGitHubUrl(url), target, url);
});

test("leaves every other URL to the normal fetch path", () => {
	for (const url of [
		"https://github.com/o",
		"https://github.com/",
		"https://github.com/orgs/x",
		"https://github.com/settings/profile",
		"https://github.com/topics/rust",
		"https://github.com/marketplace/actions",
		"https://github.com/-bad/r",
		"https://github.com/o/r/issues/new",
		"https://github.com/o/r/issues/0",
		"https://github.com/o/r/pull/abc",
		"https://github.com/o/r/pull",
		"https://github.com/o/r/pulls/1",
		"https://github.com/o/r/wiki",
		"https://github.com/o/r/actions/runs/1",
		"https://github.com/o/r/blob",
		"https://github.com/o/r/tree/",
		"https://github.com/o/r/commit/not-a-sha",
		"https://github.com/o/r/commit/abc1234/extra",
		"https://github.com/o/r/releases/tag",
		"https://github.com/o/r/releases/download/v1/a.zip",
		"https://github.com/o/%E0%A4%A",
		"https://raw.githubusercontent.com/o/r",
		"https://gist.github.com/o/0123abcd",
		"https://github.example.com/o/r",
		"https://ghe.corp.net/o/r/blob/main/a.ts",
		"https://api.github.com/repos/o/r",
		"https://github.com.evil.test/o/r",
		"https://evilgithub.com/o/r",
		"ftp://github.com/o/r",
		"not a url",
	]) {
		assert.equal(parseGitHubUrl(url), undefined, url);
	}
});

test("takes the token from GH_TOKEN, then GITHUB_TOKEN, then gh, once per process", async () => {
	let ghCalls = 0;
	const gh = async () => (ghCalls++, "gh-token");
	assert.equal(await tokenSource({ GH_TOKEN: " env-gh \n", GITHUB_TOKEN: "env-github" }, gh)(), "env-gh");
	assert.equal(await tokenSource({ GH_TOKEN: "  ", GITHUB_TOKEN: "env-github" }, gh)(), "env-github");
	assert.equal(ghCalls, 0);
	const token = tokenSource({ GH_TOKEN: "" }, gh);
	assert.deepEqual(await Promise.all([token(), token()]), ["gh-token", "gh-token"]);
	assert.equal(await token(), "gh-token");
	assert.equal(ghCalls, 1);
	// No token anywhere: undefined, also remembered.
	let misses = 0;
	const none = tokenSource({}, async () => (misses++, undefined));
	assert.equal(await none(), undefined);
	assert.equal(await none(), undefined);
	assert.equal(misses, 1);
});

test("formats helpers: Link pages, timestamps, fences around backticks", () => {
	const link = '<https://api.github.com/x?page=2>; rel="next", <https://api.github.com/x?page=42>; rel="last"';
	assert.equal(linkPage(link, "next"), "https://api.github.com/x?page=2");
	assert.equal(linkPage(link, "last"), "https://api.github.com/x?page=42");
	assert.equal(linkPage(link, "prev"), undefined);
	assert.equal(linkPage(null, "last"), undefined);
	assert.equal(when("2026-11-18T02:09:50Z"), "2026-11-18 02:09 UTC");
	assert.equal(when(null), "unknown");
	assert.equal(fenced("a\n", "ts"), "```ts\na\n```");
	assert.equal(fenced("x ```` y"), "`````\nx ```` y\n`````");
});

describe("GitHub documents", () => {
	const realFetch = globalThis.fetch;
	afterEach(() => {
		globalThis.fetch = realFetch;
	});
	const token = async () => "tok";
	type Route = unknown | ((init: RequestInit) => Response);
	/** Answers api.github.com requests by `path?query` (`graphql` for GraphQL); anything else is a 404. Returns the requests made. */
	function github(routes: Record<string, Route>) {
		const calls: { key: string; init: RequestInit }[] = [];
		globalThis.fetch = (async (input: string, init: RequestInit) => {
			const url = new URL(String(input));
			assert.equal(url.origin, "https://api.github.com");
			const key = url.pathname === "/graphql" ? "graphql" : `${url.pathname}${url.search}`;
			calls.push({ key, init });
			const route = routes[key];
			if (route === undefined) return Response.json({ message: "Not Found" }, { status: 404 });
			return typeof route === "function" ? route(init) : Response.json(route);
		}) as typeof fetch;
		return calls;
	}
	const raw = (text: string) => () => new Response(text);
	const base64 = (text: string | Buffer) => Buffer.from(text).toString("base64");

	const REPO = {
		nameWithOwner: "o/r",
		url: "https://github.com/o/r",
		description: "A Rust compiler backend",
		homepageUrl: "https://r.dev",
		createdAt: "2024-01-02T03:04:05Z",
		pushedAt: "2026-11-30T10:00:00Z",
		isArchived: false,
		isFork: true,
		isPrivate: false,
		isTemplate: false,
		parent: { nameWithOwner: "up/r" },
		stargazerCount: 12345,
		forkCount: 67,
		watchers: { totalCount: 8 },
		issues: { totalCount: 9 },
		pullRequests: { totalCount: 3 },
		licenseInfo: { name: "MIT License", spdxId: "MIT" },
		repositoryTopics: { nodes: [{ topic: { name: "rust" } }, { topic: { name: "compiler" } }] },
		primaryLanguage: { name: "Rust" },
		languages: { totalSize: 10000, edges: [{ size: 9000, node: { name: "Rust" } }, { size: 996, node: { name: "Shell" } }, { size: 4, node: { name: "C" } }] },
		defaultBranchRef: { name: "main", target: { history: { totalCount: 1230 } } },
		latestRelease: { name: "Forge v0.1.3", tagName: "v0.1.3", publishedAt: "2026-12-05T21:39:00Z", url: "https://github.com/o/r/releases/tag/v0.1.3" },
	};

	test("a repository: its facts in one GraphQL query, counts from Link headers, the oldest commit, then the README", async () => {
		const calls = github({
			graphql: { data: { repository: REPO } },
			"/repos/o/r/commits?sha=main&per_page=1&page=1230": [{ sha: "f40431e0000", commit: { message: "Skeleton\n\nMore.", author: { date: "2024-01-01T09:00:00Z" } } }],
			"/repos/o/r/contributors?anon=1&per_page=1": () =>
				Response.json([{}], {
					headers: { link: '<https://api.github.com/repositories/1/contributors?anon=1&per_page=1&page=2>; rel="next", <https://api.github.com/repositories/1/contributors?anon=1&per_page=1&page=42>; rel="last"' },
				}),
			"/repos/o/r/readme": raw("# R\n\nHello.\n"),
		});
		const doc = await githubDocument("https://github.com/o/r.git#readme", token);
		assert.equal(
			doc,
			`# o/r

A Rust compiler backend

- URL: https://github.com/o/r
- Homepage: https://r.dev
- Topics: rust, compiler
- License: MIT License (MIT)
- Stars: 12,345
- Forks: 67
- Watchers: 8
- Open issues: 9
- Open pull requests: 3
- Created: 2024-01-02 03:04 UTC
- Last push: 2026-11-30 10:00 UTC
- Archived: no
- Fork: yes, of up/r
- Default branch: main
- Primary language: Rust
- Languages: Rust 90.0%, Shell 10.0%, C <0.1%
- Commits on the default branch: 1,230
- Contributors: 42
- First commit: 2024-01-01 09:00 UTC f40431e "Skeleton"
- Latest release: v0.1.3 "Forge v0.1.3", 2026-12-05 21:39 UTC — https://github.com/o/r/releases/tag/v0.1.3

## README

# R

Hello.
`,
		);
		const graphql = calls.find((c) => c.key === "graphql")!;
		assert.equal(graphql.init.method, "POST");
		assert.deepEqual(JSON.parse(String(graphql.init.body)).variables, { owner: "o", name: "r" });
		const headers = graphql.init.headers as Record<string, string>;
		assert.equal(headers.authorization, "Bearer tok");
		assert.equal(headers["x-github-api-version"], "2022-11-28");
		assert.equal((calls.find((c) => c.key === "/repos/o/r/readme")!.init.headers as Record<string, string>).accept, "application/vnd.github.raw");
		assert.equal(calls.length, 4);
	});

	test("an empty repository, and parts that fail become notes instead of failing the document", async () => {
		const empty = {
			...REPO,
			description: null,
			homepageUrl: "",
			isFork: false,
			parent: null,
			isArchived: true,
			licenseInfo: { name: "Other", spdxId: "NOASSERTION" },
			repositoryTopics: { nodes: [] },
			primaryLanguage: null,
			languages: { totalSize: 0, edges: [] },
			defaultBranchRef: null,
			latestRelease: null,
		};
		const calls = github({
			graphql: { data: { repository: empty } },
			"/repos/o/r/contributors?anon=1&per_page=1": () => new Response(null, { status: 204 }),
		});
		const doc = (await githubDocument("https://github.com/o/r", token))!;
		assert.match(doc, /^# o\/r\n\n- URL: https:\/\/github\.com\/o\/r\n- License: Other\n- Stars/);
		assert.match(doc, /- Archived: yes\n- Fork: no\n- Default branch: none \(empty repository\)\n- Contributors: 0\n\n## README\n\nNo README\.\n$/);
		assert.doesNotMatch(doc, /NaN|undefined|null|Topics|Homepage|First commit|Commits on|Latest release|Languages/);
		assert.equal(calls.filter((c) => c.key.includes("/commits")).length, 0);

		github({
			graphql: { data: { repository: REPO } },
			"/repos/o/r/contributors?anon=1&per_page=1": () => Response.json({ message: "The history or contributor list is too large" }, { status: 403 }),
			"/repos/o/r/readme": () => Response.json({ message: "Bad credentials" }, { status: 401 }),
		});
		const partial = (await githubDocument("https://github.com/o/r", token))!;
		assert.match(partial, /- Contributors: unknown \(GET \/repos\/o\/r\/contributors\?anon=1&per_page=1: HTTP 403 The history or contributor list is too large\)/);
		assert.match(partial, /- First commit: unknown \(GET \/repos\/o\/r\/commits\?sha=main&per_page=1&page=1230: HTTP 404 Not Found\)/);
		assert.match(partial, /## README\n\nThe README could not be read: GET \/repos\/o\/r\/readme: HTTP 401 Bad credentials\n$/);
	});

	test("a missing repository is an API error with status 404", async () => {
		github({ graphql: { data: { repository: null }, errors: [{ type: "NOT_FOUND", message: "Could not resolve to a Repository with the name 'o/r'." }] } });
		await assert.rejects(githubDocument("https://github.com/o/r", token), (error: GitHubApiError) => {
			assert.ok(error instanceof GitHubApiError);
			assert.equal(error.status, 404);
			assert.equal(error.message, "GraphQL: Could not resolve to a Repository with the name 'o/r'.");
			return true;
		});
	});

	test("a file at a ref with slashes: the longest matching branch is the ref", async () => {
		const calls = github({
			"/repos/o/r/git/matching-refs/heads/release": [{ ref: "refs/heads/release" }, { ref: "refs/heads/release/1.0" }, { ref: "refs/heads/release/1.0-rc" }],
			"/repos/o/r/git/matching-refs/tags/release": [],
			"/repos/o/r/contents/src/a.ts?ref=release%2F1.0": { type: "file", encoding: "base64", content: base64("const a = 1;\n// ```\n"), size: 20 },
		});
		assert.equal(await githubDocument("https://github.com/o/r/blob/release/1.0/src/a.ts", token), "# src/a.ts (o/r at release/1.0)\n\n3 lines, 20 B.\n\n````ts\nconst a = 1;\n// ```\n````\n");
		assert.deepEqual(
			calls.map((c) => c.key),
			["/repos/o/r/git/matching-refs/heads/release", "/repos/o/r/git/matching-refs/tags/release", "/repos/o/r/contents/src/a.ts?ref=release%2F1.0"],
		);
	});

	test("a tag ref, a SHA ref, a raw URL with refs/heads, and paths that need encoding", async () => {
		const file = (text: string) => ({ type: "file", encoding: "base64", content: base64(text), size: text.length });
		github({
			"/repos/o/r/git/matching-refs/heads/v2": [],
			"/repos/o/r/git/matching-refs/tags/v2": [{ ref: "refs/tags/v2/beta" }],
			"/repos/o/r/contents/docs/my%20file%23.md?ref=v2%2Fbeta": file("tag"),
			"/repos/o/r/git/matching-refs/heads/0123abc": [],
			"/repos/o/r/git/matching-refs/tags/0123abc": [],
			"/repos/o/r/contents/x/Makefile?ref=0123abc": file("sha"),
			"/repos/o/r/git/matching-refs/heads/feat": [{ ref: "refs/heads/feat/x" }],
			"/repos/o/r/git/matching-refs/tags/feat": [],
			"/repos/o/r/contents/README.md?ref=feat%2Fx": file("raw"),
		});
		assert.match((await githubDocument("https://github.com/o/r/blob/v2/beta/docs/my%20file%23.md", token))!, /^# docs\/my file#\.md \(o\/r at v2\/beta\)\n\n1 lines, 3 B\.\n\n```md\ntag\n```\n$/);
		assert.match((await githubDocument("https://github.com/o/r/blob/0123abc/x/Makefile", token))!, /\(o\/r at 0123abc\)\n\n1 lines, 3 B\.\n\n```\nsha\n```\n$/);
		assert.match((await githubDocument("https://raw.githubusercontent.com/o/r/refs/heads/feat/x/README.md", token))!, /^# README\.md \(o\/r at feat\/x\)/);
	});

	test("a directory lists folders first; a binary, a large file, a symlink and a submodule", async () => {
		github({
			"/repos/o/r/contents/?ref=main": [
				{ name: "z.txt", type: "file", size: 2048 },
				{ name: "src", type: "dir", size: 0 },
				{ name: "link", type: "symlink", size: 4 },
				{ name: "vendor", type: "submodule", size: 0 },
				{ name: "a.bin", type: "file", size: 3 * 1024 * 1024 },
			],
		});
		assert.equal(await githubDocument("https://github.com/o/r/tree/main", token), "# / (o/r at main)\n\n5 entries:\n\n- src/\n- a.bin (3.0 MB)\n- link (symlink)\n- vendor (submodule)\n- z.txt (2.0 KB)\n");
		github({
			"/repos/o/r/contents/img.png?ref=main": { type: "file", encoding: "base64", content: base64(Buffer.from([0x89, 0x50, 0, 0x47])), size: 4, download_url: "https://raw.githubusercontent.com/o/r/main/img.png" },
			"/repos/o/r/contents/big.txt?ref=main": (init: RequestInit) =>
				(init.headers as Record<string, string>).accept === "application/vnd.github.raw" ? new Response("big\ntext") : Response.json({ type: "file", encoding: "none", content: "", size: 2_000_000 }),
			"/repos/o/r/contents/ln?ref=main": { type: "symlink", target: "../elsewhere" },
			"/repos/o/r/contents/sub?ref=main": { type: "submodule", submodule_git_url: "https://github.com/x/y.git", sha: "abc" },
			"/repos/o/r/git/matching-refs/heads/main": [{ ref: "refs/heads/main" }],
			"/repos/o/r/git/matching-refs/tags/main": [],
		});
		assert.equal(await githubDocument("https://github.com/o/r/blob/main/img.png", token), "# img.png (o/r at main)\n\nA binary file of 4 B: https://raw.githubusercontent.com/o/r/main/img.png\n");
		assert.equal(await githubDocument("https://github.com/o/r/blob/main/big.txt", token), "# big.txt (o/r at main)\n\n2 lines, 8 B.\n\n```txt\nbig\ntext\n```\n");
		assert.equal(await githubDocument("https://github.com/o/r/blob/main/ln", token), "# ln (o/r at main)\n\nA symlink to ../elsewhere.\n");
		assert.equal(await githubDocument("https://github.com/o/r/tree/main/sub", token), "# sub (o/r at main)\n\nA submodule: https://github.com/x/y.git at abc.\n");
	});

	const ISSUE = {
		html_url: "https://github.com/o/r/issues/7",
		title: "Crash on start",
		state: "closed",
		state_reason: "not_planned",
		user: { login: "alice" },
		created_at: "2026-01-01T10:00:00Z",
		updated_at: "2026-01-03T10:00:00Z",
		closed_at: "2026-01-03T10:00:00Z",
		closed_by: { login: "bob" },
		labels: [{ name: "bug" }, "p1"],
		assignees: [{ login: "bob" }],
		milestone: { title: "v1" },
		reactions: { total_count: 0 },
		comments: 3,
		body: "It crashes.\n",
	};
	const comment = (login: string, body: string, at: string) => ({ user: { login }, body, created_at: at });

	test("an issue with all its comments across pages", async () => {
		github({
			"/repos/o/r/issues/7": ISSUE,
			"/repos/o/r/issues/7/comments?per_page=100": () =>
				Response.json([comment("bob", "Can't reproduce.", "2026-01-02T10:00:00Z"), comment("alice", "Still there.", "2026-01-02T11:00:00Z")], {
					headers: { link: '<https://api.github.com/repositories/1/issues/7/comments?per_page=100&page=2>; rel="next"' },
				}),
			"/repositories/1/issues/7/comments?per_page=100&page=2": [{ user: null, body: "Closing.", created_at: "2026-01-03T10:00:00Z" }],
		});
		assert.equal(
			await githubDocument("https://github.com/o/r/issues/7", token),
			`# Issue #7: Crash on start

- URL: https://github.com/o/r/issues/7
- State: closed (not planned)
- Author: @alice
- Created: 2026-01-01 10:00 UTC
- Updated: 2026-01-03 10:00 UTC
- Closed: 2026-01-03 10:00 UTC by @bob
- Labels: bug, p1
- Assignees: @bob
- Milestone: v1
- Comments: 3

It crashes.

## Comments (3)

### @bob · 2026-01-02 10:00 UTC

Can't reproduce.

### @alice · 2026-01-02 11:00 UTC

Still there.

### ghost · 2026-01-03 10:00 UTC

Closing.
`,
		);
	});

	test("a pull request: merge state, reviews, review comments and changed files; a failed part is a note", async () => {
		const pr = {
			merged_at: null,
			draft: true,
			state: "open",
			mergeable: false,
			mergeable_state: "dirty",
			base: { label: "o:main" },
			head: { label: "alice:fix/x" },
			commits: 2,
			additions: 10,
			deletions: 3,
			changed_files: 2,
			requested_reviewers: [{ login: "carol" }],
		};
		github({
			"/repos/o/r/issues/8": { ...ISSUE, html_url: "https://github.com/o/r/pull/8", title: "Fix", state: "open", state_reason: null, closed_at: null, comments: 0, labels: [], assignees: [], milestone: null, body: null, pull_request: {} },
			"/repos/o/r/issues/8/comments?per_page=100": [],
			"/repos/o/r/pulls/8": pr,
			"/repos/o/r/pulls/8/reviews?per_page=100": [
				{ user: { login: "bob" }, state: "CHANGES_REQUESTED", submitted_at: "2026-01-02T10:00:00Z", body: "Needs a test." },
				{ user: { login: "carol" }, state: "PENDING", body: "" },
			],
			"/repos/o/r/pulls/8/files?per_page=100": [
				{ filename: "src/a.ts", status: "modified", additions: 9, deletions: 3 },
				{ filename: "src/b.ts", previous_filename: "src/old.ts", status: "renamed", additions: 1, deletions: 0 },
			],
		});
		const doc = (await githubDocument("https://github.com/o/r/pull/8/files", token))!;
		assert.match(doc, /^# Pull request #8: Fix\n\n- URL: https:\/\/github\.com\/o\/r\/pull\/8\n- State: open, draft\n/);
		assert.match(
			doc,
			/- Comments: 0\n- Branches: o:main ← alice:fix\/x\n- Merge state: has conflicts \(dirty\)\n- Changes: 2 commits, \+10 −3 in 2 files\n- Requested reviewers: @carol\n\nNo description\.\n\n## Comments \(0\)\n\nNone\.\n\n## Reviews \(1\)\n\n- @bob: changes requested, 2026-01-02 10:00 UTC\n\nNeeds a test\.\n\n/,
		);
		assert.match(doc, /## Review comments\n\nCould not be read: GET \/repos\/o\/r\/pulls\/8\/comments\?per_page=100: HTTP 404 Not Found\n\n/);
		assert.match(doc, /## Changed files \(2\)\n\n- src\/a\.ts: modified, \+9 −3\n\n- src\/b\.ts \(from src\/old\.ts\): renamed, \+1 −0\n$/);
	});

	test("a merged pull request and a closed one", async () => {
		const routes = (pr: object) => ({
			"/repos/o/r/issues/9": { ...ISSUE, pull_request: {}, comments: 0 },
			"/repos/o/r/issues/9/comments?per_page=100": [],
			"/repos/o/r/pulls/9": { base: { label: "o:main" }, head: { label: "o:x" }, commits: 1, additions: 1, deletions: 1, changed_files: 1, requested_reviewers: [], ...pr },
			"/repos/o/r/pulls/9/reviews?per_page=100": [],
			"/repos/o/r/pulls/9/comments?per_page=100": [{ user: { login: "bob" }, path: "a.ts", line: null, original_line: 4, created_at: "2026-01-02T10:00:00Z", body: "Nit.", in_reply_to_id: 1 }],
			"/repos/o/r/pulls/9/files?per_page=100": [],
		});
		github(routes({ merged_at: "2026-01-04T10:00:00Z", merged_by: { login: "bob" }, state: "closed" }));
		const merged = (await githubDocument("https://github.com/o/r/pull/9", token))!;
		assert.match(merged, /- State: merged\n/);
		assert.match(merged, /- Merge state: merged 2026-01-04 10:00 UTC by @bob\n/);
		assert.match(merged, /## Review comments \(1\)\n\n### @bob on a\.ts:4 · 2026-01-02 10:00 UTC \(reply\)\n\nNit\./);
		github(routes({ merged_at: null, state: "closed" }));
		assert.match((await githubDocument("https://github.com/o/r/pull/9", token))!, /- Merge state: closed without merging\n/);
		github(routes({ merged_at: null, state: "open", mergeable: null, mergeable_state: "unknown" }));
		assert.match((await githubDocument("https://github.com/o/r/pull/9", token))!, /- Merge state: mergeability not computed yet \(unknown\)\n/);
	});

	test("issue and pull request lists go through search with the page's own query", async () => {
		const result = {
			total_count: 120,
			items: [
				{ number: 5, title: "A", state: "open", user: { login: "a" }, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-02T00:00:00Z", comments: 1, labels: [{ name: "bug" }] },
				{ number: 4, title: "B", state: "closed", pull_request: { merged_at: "2026-01-03T00:00:00Z" }, user: { login: "b" }, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-03T00:00:00Z", comments: 0, labels: [] },
			],
		};
		const search = (q: string) => `/search/issues?q=${encodeURIComponent(q)}&sort=created&order=desc&per_page=50`;
		const calls = github({
			[search("repo:o/r is:issue is:open")]: result,
			[search("repo:o/r is:issue label:bug")]: result,
			[search("repo:o/r is:pr is:closed author:a")]: result,
		});
		const open = (await githubDocument("https://github.com/o/r/issues", token))!;
		assert.equal(
			open,
			"# Issues in o/r: is:issue is:open\n\n120 found, newest first; showing 2.\n\n- #5 A — open, @a, created 2026-01-01 00:00 UTC, updated 2026-01-02 00:00 UTC, comments: 1, labels: bug\n- #4 B — merged, @b, created 2026-01-01 00:00 UTC, updated 2026-01-03 00:00 UTC, comments: 0\n",
		);
		assert.match((await githubDocument("https://github.com/o/r/issues?q=label%3Abug", token))!, /^# Issues in o\/r: is:issue label:bug\n/);
		assert.match((await githubDocument("https://github.com/o/r/pulls?q=is%3Apr+is%3Aclosed+author%3Aa", token))!, /^# Pull requests in o\/r: is:pr is:closed author:a\n/);
		assert.equal(calls.length, 3);
	});

	test("releases: the list, the latest, one by a tag with a slash", async () => {
		const release = (tag: string, extra = {}) => ({
			tag_name: tag,
			name: tag,
			published_at: "2026-01-01T00:00:00Z",
			author: { login: "a" },
			html_url: `https://github.com/o/r/releases/tag/${tag}`,
			assets: [],
			body: `Notes for ${tag}.`,
			...extra,
		});
		github({
			"/repos/o/r/releases?per_page=20": [release("v2", { name: "Two", prerelease: true, assets: [{ name: "a.zip", size: 2048 }] }), release("v1", { body: "" })],
			"/repos/o/r/releases/latest": release("v2"),
			"/repos/o/r/releases/tags/v1%2Fbeta": release("v1/beta"),
		});
		assert.equal(
			await githubDocument("https://github.com/o/r/releases", token),
			"# Releases of o/r, newest first\n\n## v2: Two\n\n- Published: 2026-01-01 00:00 UTC\n- Author: @a\n- Prerelease: yes\n- URL: https://github.com/o/r/releases/tag/v2\n- Assets: a.zip (2.0 KB)\n\nNotes for v2.\n\n## v1\n\n- Published: 2026-01-01 00:00 UTC\n- Author: @a\n- URL: https://github.com/o/r/releases/tag/v1\n\nNo release notes.\n",
		);
		assert.match((await githubDocument("https://github.com/o/r/releases/latest", token))!, /^# Release of o\/r\n\n## v2\n/);
		assert.match((await githubDocument("https://github.com/o/r/releases/tag/v1/beta", token))!, /## v1\/beta\n[\s\S]*Notes for v1\/beta\./);
	});

	test("commits of the default branch, of a ref with a slash and a path, and one commit with its diff", async () => {
		const commit = (sha: string, message: string, author: object | null) => ({ sha, author, commit: { message, author: { name: "Al", date: "2026-01-01T00:00:00Z" } } });
		github({
			"/repos/o/r/commits?per_page=50": [commit("aaaaaaa1", "First line\n\nbody", { login: "al" }), commit("bbbbbbb2", "Other", null)],
			"/repos/o/r/git/matching-refs/heads/feature": [{ ref: "refs/heads/feature/x" }],
			"/repos/o/r/git/matching-refs/tags/feature": [],
			"/repos/o/r/commits?sha=feature%2Fx&path=src%2Fa.ts&per_page=50": [],
			"/repos/o/r/commits/abc1234": {
				sha: "abc1234ffff",
				html_url: "https://github.com/o/r/commit/abc1234ffff",
				author: { login: "al" },
				committer: null,
				commit: { message: "Fix ``` parsing", author: { name: "Al", email: "al@x.test", date: "2026-01-01T00:00:00Z" }, committer: { name: "GitHub", email: "noreply@github.com", date: "2026-01-02T00:00:00Z" } },
				parents: [{ sha: "1111111aaaa" }],
				stats: { additions: 1200, deletions: 1 },
				files: [
					{ filename: "a.ts", status: "modified", additions: 1200, deletions: 1, patch: "@@ -1 +1 @@\n-a\n+b" },
					{ filename: "img.png", status: "added", additions: 0, deletions: 0 },
				],
			},
		});
		assert.equal(
			await githubDocument("https://github.com/o/r/commits", token),
			"# Commits of o/r on the default branch, newest first\n\n- aaaaaaa 2026-01-01 00:00 UTC @al: First line\n- bbbbbbb 2026-01-01 00:00 UTC Al: Other\n",
		);
		assert.equal(await githubDocument("https://github.com/o/r/commits/feature/x/src/a.ts", token), "# Commits of o/r on feature/x, touching src/a.ts, newest first\n\nNo commits.\n");
		assert.equal(
			await githubDocument("https://github.com/o/r/commit/abc1234", token),
			"# Commit abc1234ffff in o/r\n\n- URL: https://github.com/o/r/commit/abc1234ffff\n- Author: Al <al@x.test> (@al), 2026-01-01 00:00 UTC\n- Committer: GitHub <noreply@github.com>, 2026-01-02 00:00 UTC\n- Parents: 1111111\n- Changes: +1,200 −1\n\n````\nFix ``` parsing\n````\n\n## Files (2)\n\n- a.ts: modified, +1200 −1\n\n- img.png: added, +0 −0\n\n## Diff\n\n### a.ts\n\n```diff\n@@ -1 +1 @@\n-a\n+b\n```\n",
		);
	});

	test("retries a transient error once; reports an exhausted rate limit and a network failure", async () => {
		let attempts = 0;
		github({ "/repos/o/r/releases/latest": () => (++attempts === 1 ? new Response("busy", { status: 502 }) : Response.json({ tag_name: "v1", assets: [], author: null })) });
		assert.match((await githubDocument("https://github.com/o/r/releases/latest", token))!, /## v1/);
		assert.equal(attempts, 2);

		attempts = 0;
		github({
			"/repos/o/r/releases/latest": () => (
				attempts++, Response.json({ message: "API rate limit exceeded" }, { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1800000000" } })
			),
		});
		await assert.rejects(githubDocument("https://github.com/o/r/releases/latest", token), {
			message: "GET /repos/o/r/releases/latest: HTTP 403 API rate limit exceeded (rate limit exhausted until 2027-01-15T08:00:00.000Z)",
		});
		assert.equal(attempts, 1);

		globalThis.fetch = (async () => {
			throw new TypeError("fetch failed");
		}) as typeof fetch;
		await assert.rejects(githubDocument("https://github.com/o/r/releases/latest", token), (error) => error instanceof GitHubApiError && error.message === "GET /repos/o/r/releases/latest: fetch failed");
	});

	test("an abort ends the call instead of becoming an API error", async () => {
		const controller = new AbortController();
		globalThis.fetch = (async () => {
			controller.abort();
			throw new DOMException("aborted", "AbortError");
		}) as typeof fetch;
		await assert.rejects(githubDocument("https://github.com/o/r/releases/latest", token, controller.signal), { name: "AbortError" });
	});

	test("asks for no token for a URL the API path does not cover, and reads nothing without one", async () => {
		globalThis.fetch = (() => assert.fail("no request without a GitHub target or token")) as typeof fetch;
		let asked = 0;
		assert.equal(await githubDocument("https://example.com/o/r", async () => (asked++, "tok")), undefined);
		assert.equal(await githubDocument("https://github.com/o/r/wiki", async () => (asked++, "tok")), undefined);
		assert.equal(asked, 0);
		assert.equal(await githubDocument("https://github.com/o/r", async () => undefined), undefined);
	});
});
