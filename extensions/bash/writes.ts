// The files a bash command writes, read from where it writes them, for the commit check (commit.ts).
//
// A bash call's change to a file counts as the session's own when the command writes that file
// (commit.ts `writtenFiles`, `commandChanged`). Only write positions count: 81fe1b6ef5 counted every
// file a command named, so `cat a.ts` or a test run naming a.ts claimed another agent's edit of it
// made while the command ran, and the next `git commit -am` took that edit. Write positions:
// - a redirect's target (`> f`, `>> f`, `2> f`, `&> f`, `>& f`, `<> f`), also without a command;
// - `tee`, `rm`/`touch`/`truncate`/`unlink`/`shred`, `cp`/`mv`/`install`/`ln`/`rsync`/`ditto`
//   destinations (`-t dir` too; `mv` sources), `dd of=`, `sort -o`, `curl -o`, `wget -O`;
// - in-place editors and formatters: `sed -i`, `perl -i`, `prettier --write`, `biome … --write`,
//   `eslint --fix`, `ruff format`/`ruff check --fix`, `gofmt -w`, `goimports -w`, `rustfmt`,
//   `black`, `isort`, `clang-format -i`, also behind `npx`/`bunx`/`pnpm exec`/`uv run`;
// - `git checkout|restore|rm|mv` paths;
// - in an interpreter's inline code (`-c`/`-e` or a heredoc on stdin), the path of a write call:
//   `open('f', 'w')` (or a variable the code sets to a literal), `Path('f').write_text`,
//   `writeFileSync('f'`, `File.write('f'`, perl's `open(F, '>', 'f')`. A path the code only reads
//   (`require('./package.json')`, `open('a.ts').read()`) is not written.
// Each path is resolved where its command runs (after the command's `cd`s, with its variables); a
// path with an unknown variable, a glob, a URL, or a directory that does not exist names nothing.

import { statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { canonical } from "../lib/workspace.ts";
import { commandsWithDirs, gitCommand, type RunCommand } from "./commands.ts";

/** At most this many files of one command are read before it runs. */
const LIMIT = 64;

/** Commands that change the files they are given (options aside). */
const CHANGES_ARGS = new Set(["rm", "touch", "truncate", "unlink", "shred"]);
/** Commands whose last argument (or `-t <dir>`) is where they write (a file, or a directory the sources go into). */
const COPIES = new Set(["cp", "mv", "install", "ln", "rsync", "ditto"]);
/** Interpreters whose inline code writes the files its write calls name. */
const INTERPRETERS = /^(?:python[0-9.]*|node|nodejs|bun|deno|tsx|ruby|perl|php)$/;
/** Commands that run the tool after their own words (`npx prettier`, `uv run ruff`, `pnpm exec eslint`). */
const RUNNERS: Record<string, RegExp | undefined> = { npx: undefined, bunx: undefined, pnpx: undefined, pnpm: /^(?:exec|dlx)$/, yarn: /^(?:exec|dlx)$/, uv: /^run$/, uvx: undefined, poetry: /^run$/ };

/** Options of a command that take the next word as their value. */
const VALUED: Record<string, ReadonlySet<string>> = {
	truncate: new Set(["-s", "-r"]),
	touch: new Set(["-t", "-d", "-r", "-A"]),
	install: new Set(["-m", "-o", "-g", "-t", "-B", "-f"]),
	cp: new Set(["-t", "--target-directory"]),
	mv: new Set(["-t", "--target-directory"]),
	ln: new Set(["-t", "--target-directory"]),
	tee: new Set(["--output-error"]),
	prettier: new Set(["--config", "--ignore-path", "--parser", "--plugin", "--log-level"]),
	eslint: new Set(["-c", "--config", "--ext", "--rule", "--format", "-f", "-o", "--output-file"]),
	ruff: new Set(["--config", "--select", "--ignore", "--extend-select", "--target-version", "--line-length"]),
	black: new Set(["-l", "--line-length", "-t", "--target-version", "--config"]),
	isort: new Set(["--settings-path", "--profile", "-l", "--line-length"]),
	rustfmt: new Set(["--edition", "--config-path", "--config"]),
	"clang-format": new Set(["--style", "-style"]),
};

/** `args` without options and their values (`--` ends the options). */
const plainArgs = (args: readonly string[], valued: ReadonlySet<string> = new Set()) => {
	const end = args.indexOf("--");
	return args.filter((arg, i) => (end >= 0 && i > end) || (!arg.startsWith("-") && i !== end && !(i > 0 && valued.has(args[i - 1]!) && (end < 0 || i < end))));
};

/** The value of option `names` (`-o f`, `-of`, `--output f`, `--output=f`), if given. */
function optionValue(args: readonly string[], short: string | undefined, long: string | undefined): string | undefined {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--") return undefined;
		if (long && arg === long) return args[i + 1];
		if (long && arg.startsWith(`${long}=`)) return arg.slice(long.length + 1);
		// A short option in a cluster (`-so f`, `-Of`): the value follows it.
		if (short && /^-[a-zA-Z]+/.test(arg) && !arg.startsWith("--")) {
			const at = arg.indexOf(short, 1);
			if (at > 0) return arg.slice(at + 1) || args[i + 1];
		}
	}
	return undefined;
}

/** The tool a runner runs, with its arguments (`npx prettier --write a` → `prettier --write a`), or `command` itself. */
function runTool(command: RunCommand): { name: string; args: readonly string[] } {
	if (!(command.name in RUNNERS)) return command;
	const sub = RUNNERS[command.name];
	let i = 0;
	if (sub) {
		if (!sub.test(command.args[0] ?? "")) return command;
		i = 1;
	}
	while (i < command.args.length && command.args[i]!.startsWith("-")) i++;
	const inner = command.args[i];
	return inner === undefined ? command : { name: inner.replace(/^.*\//, ""), args: command.args.slice(i + 1) };
}

/** Formatters and fixers that rewrite the files they are given, when `args` say so. */
function formats(name: string, args: readonly string[]): boolean {
	const has = (...flags: string[]) => args.some((arg) => flags.includes(arg) || flags.some((flag) => flag.startsWith("--") && arg.startsWith(`${flag}=`)));
	switch (name) {
		case "prettier":
			return has("--write", "-w");
		case "biome":
			return ["format", "check", "lint"].includes(args[0] ?? "") && has("--write", "--apply", "--apply-unsafe", "--fix");
		case "eslint":
			return has("--fix");
		case "ruff":
			return args[0] === "format" ? !has("--check", "--diff") : args[0] === "check" && has("--fix");
		case "gofmt":
		case "goimports":
			return args.some((arg) => /^-[a-z]*w/.test(arg));
		case "rustfmt":
		case "black":
		case "isort":
			return !has("--check", "--diff");
		case "clang-format":
			return has("-i");
		default:
			return false;
	}
}

/** A path in a write call of inline code: the literal, or a variable the code sets to one. */
const WRITE_CALLS = [
	// Python/Ruby/PHP `open(p, 'w')`, Ruby `File.open(p, 'a')`: a mode that writes.
	/\bopen\(\s*(?<path>(["'])[^"'\n]+\2|[A-Za-z_]\w*)\s*,\s*(["'])[^"'\n]*[wax+][^"'\n]*\3/g,
	// Python pathlib, Node fs, Ruby/PHP file writes.
	/\bPath\(\s*(?<path>(["'])[^"'\n]+\2|[A-Za-z_]\w*)\s*\)\s*\.\s*(?:write_text|write_bytes|touch|unlink)\b/g,
	/\b(?:writeFileSync|appendFileSync|writeFile|appendFile|createWriteStream|rmSync|unlinkSync|truncateSync|File\.write|IO\.write|file_put_contents)\(\s*(?<path>(["'])[^"'\n]+\2|[A-Za-z_]\w*)/g,
	// Perl `open(my $f, '>', 'f')`, `open(F, ">f")`.
	/\bopen\s*\(?\s*[^,()]+,\s*(["'])>{1,2}\1\s*,\s*(?<path>(["'])[^"'\n]+\3)/g,
	/\bopen\s*\(?\s*[^,()]+,\s*(["'])>{1,2}\s*(?<path>[^"'\s>][^"'\n]*)\1/g,
];

/** The paths the write calls of inline `code` name. */
function codeWrites(code: string): string[] {
	const literals = new Map<string, string>();
	for (const match of code.matchAll(/\b([A-Za-z_]\w*)\s*=\s*(["'])([^"'\n]+)\2/g)) literals.set(match[1]!, match[3]!);
	const out: string[] = [];
	for (const pattern of WRITE_CALLS) {
		for (const match of code.matchAll(pattern)) {
			const path = match.groups!.path!;
			const literal = /^["']/.test(path) ? path.slice(1, -1) : (literals.get(path) ?? (pattern === WRITE_CALLS[4] ? path : undefined));
			if (literal) out.push(literal);
		}
	}
	return out;
}

/** The paths (as written, relative to where the command runs) `command` writes. */
function writes(command: RunCommand): string[] {
	const { name, args } = runTool(command);
	const plain = plainArgs(args, VALUED[name]);
	const out: string[] = [...(command.outputs ?? []).map((word) => word.value)];
	// `biome check`/`ruff format`: the first plain word is a subcommand.
	if (name === "tee" || CHANGES_ARGS.has(name) || formats(name, args)) out.push(...(name === "biome" || name === "ruff" ? plain.slice(1) : plain));
	else if (COPIES.has(name)) {
		const target = optionValue(args, "t", "--target-directory");
		const [dest, sources] = target !== undefined ? [target, plain] : [plain.at(-1), plain.slice(0, -1)];
		if (dest !== undefined && (target !== undefined || plain.length >= 2)) out.push(...(target === undefined ? [dest] : []), ...sources.map((source) => `${dest}/${basename(source)}`));
		if (name === "mv") out.push(...sources);
	} else if (name === "dd") out.push(...args.flatMap((arg) => (arg.startsWith("of=") ? [arg.slice(3)] : [])));
	else if (name === "sort" || name === "curl" || name === "wget") {
		const value = name === "wget" ? optionValue(args, "O", "--output-document") : optionValue(args, "o", "--output");
		if (value !== undefined && value !== "-") out.push(value);
	}
	else if ((name === "sed" || name === "gsed") && args.some((arg) => /^-[a-zA-Z]*i|^--in-place/.test(arg))) {
		// The script is the first plain word unless one comes with -e/-f.
		const scripted = args.some((arg) => /^-[a-zA-Z]*[ef]$|^--(?:expression|file)/.test(arg));
		const values = new Set(args.flatMap((arg, i) => (/^-[a-zA-Z]*[ef]$/.test(arg) ? [i + 1] : [])));
		const files = args.filter((arg, i) => !arg.startsWith("-") && !values.has(i));
		out.push(...(scripted ? files : files.slice(1)));
	} else if (name === "perl" && args.some((arg) => /^-[a-zA-Z]*i/.test(arg))) {
		const values = new Set(args.flatMap((arg, i) => (/^-[a-zA-Z]*[eE]$/.test(arg) ? [i + 1] : [])));
		out.push(...args.filter((arg, i) => !arg.startsWith("-") && !values.has(i)));
	} else if (INTERPRETERS.test(name)) {
		const flag = args.findIndex((arg) => /^-[a-zA-Z]*[ceE]$/.test(arg));
		const code = flag >= 0 ? args[flag + 1] : args.includes("-") || plain.length === 0 ? command.input : undefined;
		out.push(...codeWrites(code ?? ""));
	} else {
		const git = gitCommand(command);
		if (git && ["checkout", "restore", "rm", "mv"].includes(git.subcommand)) {
			const end = git.args.indexOf("--");
			out.push(...(end >= 0 ? git.args.slice(end + 1) : plainArgs(git.args).slice(git.subcommand === "checkout" ? 1 : 0)));
		}
	}
	return out;
}

/** The files (absolute, canonical; existing, or new in a directory that exists) `command`, run in `cwd` with `vars`, writes. */
export function writtenPaths(command: string, cwd: string, vars: Readonly<Record<string, string | undefined>> = {}): string[] {
	const found = new Set<string>();
	for (const { command: run, dir, vars: shell } of commandsWithDirs(command, cwd, vars)) {
		for (const written of writes(run)) {
			if (found.size >= LIMIT) return [...found];
			const expanded = written.replace(/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g, (all, a, b) => shell[a ?? b] ?? all);
			const text = expanded === "~" ? (shell.HOME ?? homedir()) : expanded.startsWith("~/") ? join(shell.HOME ?? homedir(), expanded.slice(2)) : expanded;
			if (!text || text.includes("$") || /[*?[]/.test(text) || text.includes("://") || (!isAbsolute(text) && dir === undefined)) continue;
			const path = canonical(resolve(dir ?? "/", text));
			if (path.startsWith("/dev/")) continue;
			try {
				const stat = statSync(path, { throwIfNoEntry: false });
				if (stat ? stat.isFile() : statSync(dirname(path)).isDirectory()) found.add(path);
			} catch {
				// Its directory does not exist: no file.
			}
		}
	}
	return [...found];
}
