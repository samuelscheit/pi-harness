// Refusal of a `tool` command fed a heredoc the shell expands (extensions/bash/heredoc.ts).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { describe, test } from "node:test";
import { expandedToolInputs, quotedToolSubstitutions, toolHeredocRefusal, toolHeredocRewrite, toolQuotedArgumentRefusal } from "../extensions/bash/heredoc.ts";

const BLOCK = "<<<<<<< SEARCH\nold\n=======\nnew\n>>>>>>> REPLACE";
const INCIDENT = `V=Zpo/Fiktion.lean\ntool edit - <<EOF && lake build\n$V\n<<<<<<< SEARCH\n/-- see \`zpo.p130e_1_fiktion\` -/\n=======\n/-- see \`zpo.p130e_1\` -/\n>>>>>>> REPLACE\nEOF\n`;

describe("refused: a tool reads an unquoted heredoc with expansions (of `tool edit -`: in its block lines)", () => {
	for (const [command, expansions] of [
		// The path line's `$V` is meant; the backtick spans in the blocks are not.
		[INCIDENT, ["`zpo.p130e_1_fiktion`", "`zpo.p130e_1`"]],
		[`tool edit - <<EOF\na.ts\n${BLOCK.replace("new", "const s = `${x}`")}\nEOF`, ["`${x}`"]],
		[`tool edit - <<EOF\na.ts\n${BLOCK.replace("old", "x = $((1 + 2)) $1 ${DIR}")}\nEOF`, ["$((1 + 2))", "$1", "${DIR}"]],
		// `<<-` strips tabs before the markers too; the body is expanded all the same.
		["tool edit - <<-EOF\n\ta.ts\n\t<<<<<<< SEARCH\n\t`x`\n\t=======\n\ty\n\t>>>>>>> REPLACE\n\tEOF", ["`x`"]],
		// A block without its end runs to the end of the body.
		["tool edit - <<EOF\na.ts\n<<<<<<< SEARCH\n$X\nEOF", ["$X"]],
		// Other tools that read stdin, and wrappers: every expansion counts.
		["tool workflow --args - <<EOF\n{\"code\": \"return \\`$HOME\\`\"}\nEOF", ["$HOME"]],
		[`timeout 60 tool edit - <<EOF\n$X\n${BLOCK.replace("old", "$Y")}\nEOF`, ["$Y"]],
		[`tool edit - 0<<EOF\na.ts\n${BLOCK.replace("new", "$X")}\nEOF`, ["$X"]],
		// Piped into the tool: not read as blocks by the shell's command, so every expansion.
		["cat <<EOF | tool edit -\n$X\nEOF", ["$X"]],
		// One of several heredocs, in a chain after other heredocs.
		[`cat > notes <<EOF\n$keep\nEOF\ntool edit - <<'A' && tool edit - <<B\n$quoted\nA\na.ts\n${BLOCK.replace("old", "`run`")}\nB`, ["`run`"]],
		[`if true; then tool edit - <<EOF\n$X\n${BLOCK.replace("old", "$Z")}\nEOF\nfi`, ["$Z"]],
	] as const) {
		test(JSON.stringify(command), () => assert.deepEqual(expandedToolInputs(command).flatMap((f) => f.expansions), expansions));
	}
});

describe("allowed: expansions on the path lines of `tool edit -` (2026-12-06: all 20 refusals were `$F`-style paths)", () => {
	for (const command of [
		`F=a.ts && tool edit - <<EOF\n$F\n${BLOCK}\nEOF`,
		`tool edit - <<EOF\n$(pwd)/a.ts\n${BLOCK}\n\${DIR}/b.ts\n${BLOCK}\nEOF`,
		"tool edit - <<EOF\n$1\nEOF",
		`tool edit - <<EOF\n$R/$P1\n${BLOCK}\n$R/$P104\n${BLOCK}\nEOF`,
		// Text after the last block is a path line to the tool (it fails there), not block content.
		`tool edit - <<EOF\na.ts\n${BLOCK}\n$X\nEOF`,
	]) {
		test(JSON.stringify(command), () => {
			assert.equal(toolHeredocRefusal(command), undefined);
			assert.equal(toolHeredocRewrite(command), undefined, "nothing to rewrite");
		});
	}
});

describe("rewritten: block lines of an unquoted `tool edit -` heredoc are escaped, path lines still expand", () => {
	const run = (command: string) => execFileSync("bash", ["-c", command.replace(/\btool edit -/g, "cat").replace("lake build", ":")], { encoding: "utf8" });
	for (const [command, body] of [
		[INCIDENT, "Zpo/Fiktion.lean\n<<<<<<< SEARCH\n/-- see `zpo.p130e_1_fiktion` -/\n=======\n/-- see `zpo.p130e_1` -/\n>>>>>>> REPLACE\n"],
		// Every expansion and the shell's escape character reach the tool as written.
		[`F=a.ts; tool edit - <<EOF\n$F\n<<<<<<< SEARCH\nlet s = \`\${x}\` + $(y) + $((1+2)) + $HOME\n=======\nprint("\\n")\n>>>>>>> REPLACE\nEOF\n`, 'a.ts\n<<<<<<< SEARCH\nlet s = `${x}` + $(y) + $((1+2)) + $HOME\n=======\nprint("\\n")\n>>>>>>> REPLACE\n'],
		// Two files, `<<-` with tabs, and a heredoc in a chain.
		[
			`D=src; tool edit - <<-EOF && echo ok\n\t$D/a.ts\n\t<<<<<<< SEARCH\n\t\`a\`\n\t=======\n\tb\n\t>>>>>>> REPLACE\n\t$D/b.ts\n\t<<<<<<< SEARCH\n\t$c\n\t=======\n\td\n\t>>>>>>> REPLACE\nEOF\n`,
			"src/a.ts\n<<<<<<< SEARCH\n`a`\n=======\nb\n>>>>>>> REPLACE\nsrc/b.ts\n<<<<<<< SEARCH\n$c\n=======\nd\n>>>>>>> REPLACE\nok\n",
		],
	] as const) {
		test(JSON.stringify(command), () => {
			const out = toolHeredocRewrite(command)!;
			assert.ok(out, "rewritten");
			assert.equal(toolHeredocRefusal(out.command), undefined, "the rewritten command is not refused");
			assert.equal(run(out.command), body, "the tool reads the blocks verbatim and the paths expanded");
			assert.match(out.note, /^Rewritten before it ran: in the unquoted heredoc of `tool edit - <<-?EOF`, `\\`, `\$` and backticks of the SEARCH\/REPLACE lines were escaped/);
		});
	}

	for (const command of [
		// The shell's own escapes beside an expansion: written for the shell or for the file cannot be told.
		`tool edit - <<EOF\na.ts\n${BLOCK.replace("old", "\\$x and `y`")}\nEOF`,
		`tool edit - <<EOF\na.ts\n${BLOCK.replace("old", "a \\\\ $y")}\nEOF`,
		// Another tool, or a heredoc piped into `tool edit -`.
		"tool workflow --args - <<EOF\n$X\nEOF",
		"cat <<EOF | tool edit -\n$X\nEOF",
		// One rewritable heredoc beside one that is not.
		`tool edit - <<EOF && tool workflow --args - <<B\na.ts\n${BLOCK.replace("old", "$X")}\nEOF\n$Y\nB`,
	]) {
		test(`not rewritten: ${JSON.stringify(command)}`, () => {
			assert.notEqual(toolHeredocRefusal(command), undefined);
			assert.equal(toolHeredocRewrite(command), undefined);
		});
	}
});

describe("allowed", () => {
	for (const command of [
		// Quoted delimiters pass the body verbatim.
		`tool edit - <<'EOF'\na.ts\n${BLOCK}\n\`x\` $y $(z)\nEOF`,
		'tool edit - <<"EOF"\n`x` $y\nEOF',
		"tool edit - <<\\EOF\n`x` $y\nEOF",
		"tool edit - <<E'O'F\n`x` $y\nEOF",
		"tool edit - <<-'EOF'\n\t`x` $y\n\tEOF",
		// Unquoted without expansions reaches the tool unchanged; escaped ones are literal.
		`tool edit - <<EOF\na.ts\n${BLOCK}\nEOF`,
		"tool edit - <<EOF\nprice \\$5 and \\`x\\`\nEOF",
		// Heredocs of other commands, also beside a tool command.
		"cat > a.sh <<EOF\n$HOME `pwd`\nEOF",
		"git commit -F - <<EOF\nfix: $X\nEOF",
		"cat <<EOF > blocks\n$X\nEOF\ntool edit - < blocks",
		"tool read a.ts; cat <<EOF\n$X\nEOF",
		"tool edit - <<'EOF' | grep x\n$X\nEOF",
		// A heredoc on another descriptor than stdin.
		"tool edit - 3<<EOF\n$X\nEOF",
		// Arguments of a tool, not stdin.
		'tool read "$HOME/a.ts"',
		"",
	]) {
		test(JSON.stringify(command), () => assert.equal(toolHeredocRefusal(command), undefined));
	}
});

describe("the refusal", () => {
	test("names the tool command, the expansions, why, and the quoted form", () => {
		const text = toolHeredocRefusal(INCIDENT)!;
		assert.match(text, /^Not run: this command feeds `tool` a heredoc with an unquoted delimiter, so the shell expands its body first:\n- `tool edit - <<EOF`\n/);
		assert.match(text, /Expanded: `` `zpo\.p130e_1_fiktion` ``|Expanded: `\`zpo\.p130e_1_fiktion\``/);
		assert.match(text, /backtick spans in Lean doc comments ran as commands/);
		assert.match(text, /`tool edit - <<'EOF'`/);
	});
});

describe("refused: a double-quoted tool argument with a backtick substitution", () => {
	for (const [command, expansions] of [
		// The incident: a backtick span in a message.
		['tool mcp__t3-code__t3_thread_send --threadId t1 --message "bitte `uebernehmen ns` und weiter"', ["`uebernehmen ns`"]],
		['tool send --message "a `b` and $(c) and `b`"', ["`b`"]],
		['tool send --message="x `y`"', ["`y`"]],
		['tool send "`y`"', ["`y`"]],
		['tool send --message "multi\nline `x`\nmore"', ["`x`"]],
		['tool send --a "ok" --b "bad `x`"', ["`x`"]],
		['tool send --message "a \\`esc\\` and `real`"', ["`real`"]],
		// Behind wrappers, in chains, loops, functions, background, pipelines.
		['timeout 60 tool send --message "x `y`"', ["`y`"]],
		['cd x && tool send --message "x `y`" && echo ok', ["`y`"]],
		['for t in a b; do tool send --threadId $t --message "x `y`"; done', ["`y`"]],
		['tool send --message "x `y`" > out.log 2>&1 &', ["`y`"]],
		['echo hi | tool send --message "x `y`"', ["`y`"]],
		['f() { tool send --message "x `y`"; }; f', ["`y`"]],
		['if tool send --message "x `y`"; then :; fi', ["`y`"]],
	] as const) {
		test(command, () => {
			assert.deepEqual(quotedToolSubstitutions(command).flatMap((f) => f.expansions), expansions);
			const text = toolQuotedArgumentRefusal(command)!;
			assert.match(text, /^Not run: this command passes `tool` a double-quoted argument with a backtick substitution/);
			assert.match(text, /single quotes/);
			assert.match(text, /--message - <<'EOF'/);
		});
	}
});

describe("allowed: tool arguments", () => {
	for (const command of [
		// Single quotes, escapes, variables, plain text.
		"tool send --message 'bitte `uebernehmen ns` und $(x)'",
		'tool send --message "bitte \\`uebernehmen ns\\` und \\$(x)"',
		'tool send --message "path $HOME/a and ${X}"',
		'tool send --message "plain text"',
		"tool send --message - <<'EOF'\nbitte `uebernehmen ns` $(x)\nEOF",
		"tool edit - <<'EOF'\n`x` $(y)\nEOF",
		// Substitution outside quotes, and `$(…)` inside them, is deliberate (a tool path from a command).
		"tool read $(pwd)/a.ts",
		'tool read "$(pwd)/a.ts"',
		'tool send --message "result: $(git rev-parse HEAD)"',
		"tool send --message `cat msg.txt`",
		// The command substitution is another command's argument.
		'echo "`date`" && tool read a.ts',
		'tool read a.ts; git commit -m "fix `x` and $(y)"',
		'git commit -m "tool send --message \\"`x`\\""',
		'x="$(tool read a.ts)"',
		'echo "tool send --message \\"`x`\\""',
		"# tool send --message \"`x`\"",
		"cat <<'EOF'\ntool send --message \"`x`\"\nEOF",
		'grep "`x`" notes',
		"",
	]) {
		test(JSON.stringify(command), () => assert.equal(toolQuotedArgumentRefusal(command), undefined));
	}
});
