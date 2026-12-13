#!/usr/bin/env node
// Build T3 Code (Nightly) from ../t3code (branch `pi-harness`) and install it into /Applications.
//
// Usage: node scripts/build-t3.ts [path/to/T3 Code (Nightly).app]

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const t3code = resolve(process.env.T3CODE_REPO ?? join(root, "../t3code"));
const dest = process.argv[2] ?? "/Applications/T3 Code (Nightly).app";

if (!existsSync(join(t3code, "scripts/build-desktop-artifact.ts"))) {
	throw new Error(`t3code repo not found at ${t3code} (set T3CODE_REPO to override)`);
}

const desktopPkg = JSON.parse(readFileSync(join(t3code, "apps/desktop/package.json"), "utf8")) as { version: string };
const baseVersion = desktopPkg.version.split("-")[0]!;
const now = new Date();
const ymd = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, "0")}${String(now.getUTCDate()).padStart(2, "0")}`;
const buildVersion = process.env.T3CODE_DESKTOP_VERSION ?? `${baseVersion}-nightly.${ymd}.9999`;

const outDir = mkdtempSync(join(tmpdir(), "t3code-build-"));
try {
	console.log(`Building T3 Code ${buildVersion} from ${t3code}...`);
	execFileSync(
		"pnpm",
		[
			"--dir",
			t3code,
			"run",
			"dist:desktop:artifact",
			"--platform",
			"mac",
			"--target",
			"dir",
			"--arch",
			process.arch === "x64" ? "x64" : "arm64",
			"--build-version",
			buildVersion,
			"--output-dir",
			outDir,
		],
		{ stdio: "inherit" },
	);

	const built = join(outDir, process.arch === "x64" ? "mac" : "mac-arm64", "T3 Code (Nightly).app");
	if (!existsSync(built)) throw new Error(`Built app bundle not found at ${built}`);

	const backup = `${dest}.pre-local-build`;
	rmSync(backup, { recursive: true, force: true });
	if (existsSync(dest)) renameSync(dest, backup);
	try {
		renameSync(built, dest);
	} catch (err) {
		if (existsSync(backup) && !existsSync(dest)) renameSync(backup, dest);
		throw err;
	}
	rmSync(backup, { recursive: true, force: true });
	console.log(`Installed ${dest} (${buildVersion}). Restart T3 Code to pick up the new build.`);
} finally {
	rmSync(outDir, { recursive: true, force: true });
}
