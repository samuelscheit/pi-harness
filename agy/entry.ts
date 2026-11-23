// Whether a module is the script Node was started with, for the entry points `agy` runs:
// the MCP server (agy/mcp/server.ts) and the hook dispatcher (agy/hooks/dispatch.ts).
//
// They run from the release behind ~/.pi/agent/harness/current, a symlink: Node resolves the
// module's own URL through it while `process.argv[1]` keeps the linked path, so comparing the two
// as given never matched, and both exited without doing anything (the server's `initialize` ended
// in EOF: "The MCP server 'pi-harness' failed to initialize", 2026-11-23).

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function isEntry(moduleUrl: string, script = process.argv[1]): boolean {
	if (!script) return false;
	try {
		return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(script);
	} catch {
		return false;
	}
}
