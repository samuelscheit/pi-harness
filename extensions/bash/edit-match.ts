// Tolerant SEARCH/REPLACE matching, all-block validation, nearest-match diagnostics, and
// BOM/CRLF-preserving content application shared by `extensions/bash/edit-blocks.ts` and
// `agy/edit-runtime.ts`.

import { existsSync, readFileSync } from "node:fs";

export interface Edit {
	oldText: string;
	newText: string;
}

/** A block; `deleteLines` when its REPLACE part is empty: whole SEARCH lines go with their line breaks. */
export interface Block extends Edit {
	deleteLines?: true;
}

export type MatchKind = "exact" | "fuzzy" | "indent";

export interface ResolvedReplacement {
	editIndex: number;
	/** Byte/char offset in LF-normalized content (without BOM). */
	matchIndex: number;
	matchLength: number;
	/** Verbatim slice of LF-normalized content that was matched. */
	matchedOldText: string;
	/** Replacement text (LF-normalized, with indentation adjusted for `indent` matches). */
	newText: string;
	kind: MatchKind;
}

export type ValidateFileResult =
	| {
			ok: true;
			path: string;
			before: string;
			/** Verbatim edits safe to pass to Pi's `edit` tool (every oldText is unique in the file). */
			edits: Edit[];
			replacements: ResolvedReplacement[];
			nextContent: string;
			tolerantMatches: number;
	  }
	| {
			ok: false;
			path: string;
			before: string;
			errors: string[];
	  };

interface LineSpan {
	/** 1-based line number. */
	lineNumber: number;
	/** Start offset in LF-normalized text. */
	start: number;
	/** End offset excluding the line's trailing `\n`. */
	contentEnd: number;
	/** End offset including the line's trailing `\n` (if any). */
	end: number;
	text: string;
}

export function normalizeToLF(text: string): string {
	return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/**
 * Mirrors Pi's `normalizeForFuzzyMatch`:
 * - NFKC normalization
 * - Strip trailing whitespace per line
 * - Smart quotes → ASCII quotes
 * - Unicode dashes/hyphens → ASCII `-`
 * - Special Unicode spaces → regular space
 */
export function normalizeForFuzzyMatch(text: string): string {
	return text
		.normalize("NFKC")
		.split("\n")
		.map((line) => line.trimEnd())
		.join("\n")
		.replace(/[\u2018\u2019\u201A\u201B]/g, "'")
		.replace(/[\u201C\u201D\u201E\u201F]/g, '"')
		.replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
		.replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ");
}

function getLineSpans(lfText: string): LineSpan[] {
	const spans: LineSpan[] = [];
	const parts = lfText.split("\n");
	let offset = 0;
	for (let i = 0; i < parts.length; i++) {
		const text = parts[i]!;
		const hasNewline = i < parts.length - 1;
		const contentEnd = offset + text.length;
		const end = hasNewline ? contentEnd + 1 : contentEnd;
		spans.push({ lineNumber: i + 1, start: offset, contentEnd, end, text });
		offset = end;
	}
	return spans;
}

function lineNumberAt(lfText: string, offset: number): number {
	let line = 1;
	for (let i = 0; i < offset && i < lfText.length; i++) {
		if (lfText.charCodeAt(i) === 10) line++;
	}
	return line;
}

function findAllOccurrences(haystack: string, needle: string): number[] {
	if (needle.length === 0) return [];
	const hits: number[] = [];
	let from = 0;
	while (true) {
		const idx = haystack.indexOf(needle, from);
		if (idx === -1) break;
		hits.push(idx);
		from = idx + needle.length;
	}
	return hits;
}

function previewText(text: string, maxLen = 60): string {
	const firstNonEmpty = text.split("\n").find((l) => l.trim().length > 0) ?? text.split("\n")[0] ?? "";
	const trimmed = firstNonEmpty.trim();
	return trimmed.length <= maxLen ? trimmed : `${trimmed.slice(0, maxLen - 1)}…`;
}

function leadingWhitespace(line: string): string {
	const match = /^[ \t]*/.exec(line);
	return match ? match[0] : "";
}

function commonIndent(lines: readonly string[]): string {
	const nonEmpty = lines.filter((l) => l.trim().length > 0);
	if (nonEmpty.length === 0) return "";
	let prefix = leadingWhitespace(nonEmpty[0]!);
	for (let i = 1; i < nonEmpty.length; i++) {
		const cur = leadingWhitespace(nonEmpty[i]!);
		let k = 0;
		while (k < prefix.length && k < cur.length && prefix[k] === cur[k]) k++;
		prefix = prefix.slice(0, k);
		if (prefix === "") break;
	}
	return prefix;
}

/**
 * Adjust `newText` indentation when a SEARCH block matched via leading-whitespace tolerance.
 * Preserves relative indentation inside `newText` by swapping the common base indent of
 * `searchLines` for the common base indent of `matchedFileLines`.
 */
function adjustReplacementIndent(searchLines: readonly string[], matchedFileLines: readonly string[], newText: string): string {
	if (newText === "") return "";
	const oldBase = commonIndent(searchLines);
	const fileBase = commonIndent(matchedFileLines);
	if (oldBase === fileBase) return newText;
	const newLines = newText.split("\n");
	const nonEmptyNew = newLines.filter((l) => l.trim().length > 0);
	if (oldBase.length > 0 && !nonEmptyNew.every((l) => l.startsWith(oldBase))) {
		return newText;
	}
	return newLines
		.map((line) => {
			if (line.trim().length === 0) return line;
			return fileBase + line.slice(oldBase.length);
		})
		.join("\n");
}

/**
 * Expand a whole-line deletion span (`deleteLines: true`) to include its trailing line break,
 * or the preceding line break when deleting the last line without a trailing newline.
 */
function expandWholeLineDeletion(
	lfText: string,
	start: number,
	end: number,
): { start: number; end: number } {
	const startsAtLineBoundary = start === 0 || lfText[start - 1] === "\n";
	if (!startsAtLineBoundary) return { start, end };
	let lineEnd = end;
	while (lineEnd < lfText.length && (lfText[lineEnd] === " " || lfText[lineEnd] === "\t")) {
		lineEnd++;
	}
	const endsAtLineBoundary = lineEnd === lfText.length || lfText[lineEnd] === "\n";
	if (!endsAtLineBoundary) return { start, end };
	let nextStart = start;
	let nextEnd = lineEnd;
	if (lineEnd < lfText.length && lfText[lineEnd] === "\n") {
		nextEnd = lineEnd + 1;
	} else if (start > 0 && lfText[start - 1] === "\n") {
		nextStart = start - 1;
	}
	const expanded = lfText.slice(nextStart, nextEnd);
	return findAllOccurrences(lfText, expanded).length === 1 ? { start: nextStart, end: nextEnd } : { start, end };
}

type SingleMatchResult =
	| { ok: true; start: number; end: number; newText: string; kind: MatchKind }
	| { ok: false; kind: "duplicate"; lines: number[]; count: number }
	| { ok: false; kind: "not_found" };

/**
 * Locate one block in `lfText` using three safe tiers:
 * 1. Exact verbatim match
 * 2. Pi's fuzzy normalization (trailing whitespace, NFKC, smart quotes/dashes, Unicode spaces)
 * 3. Unique line-level leading-whitespace / indentation-tolerant match (with indent adjustment on newText)
 */
function locateBlock(lfText: string, spans: readonly LineSpan[], block: Block): SingleMatchResult {
	const oldNorm = normalizeToLF(block.oldText);
	const newNorm = normalizeToLF(block.newText);

	// Tier 1: exact match
	const exactHits = findAllOccurrences(lfText, oldNorm);
	if (exactHits.length === 1) {
		let start = exactHits[0]!;
		let end = start + oldNorm.length;
		if (block.deleteLines) ({ start, end } = expandWholeLineDeletion(lfText, start, end));
		return { ok: true, start, end, newText: newNorm, kind: "exact" };
	}
	if (exactHits.length > 1) {
		return { ok: false, kind: "duplicate", count: exactHits.length, lines: exactHits.map((o) => lineNumberAt(lfText, o)) };
	}

	// Tier 2: Pi fuzzy normalization
	const fuzzyContent = normalizeForFuzzyMatch(lfText);
	const fuzzyOld = normalizeForFuzzyMatch(oldNorm);
	const fuzzyHits = findAllOccurrences(fuzzyContent, fuzzyOld);
	if (fuzzyHits.length === 1) {
		// Map fuzzy offsets back to original LF-normalized text.
		// Since normalizeForFuzzyMatch preserves line count, map via line-level span if whole-line,
		// or character alignment on the touched lines.
		const hitStart = fuzzyHits[0]!;
		const hitEnd = hitStart + fuzzyOld.length;
		const fuzzySpans = getLineSpans(fuzzyContent);
		const mapped = mapFuzzyRangeToOriginal(spans, fuzzySpans, hitStart, hitEnd);
		if (mapped) {
			let { start, end } = mapped;
			if (block.deleteLines) ({ start, end } = expandWholeLineDeletion(lfText, start, end));
			return { ok: true, start, end, newText: newNorm, kind: "fuzzy" };
		}
	}
	if (fuzzyHits.length > 1) {
		return { ok: false, kind: "duplicate", count: fuzzyHits.length, lines: fuzzyHits.map((o) => lineNumberAt(fuzzyContent, o)) };
	}

	// Tier 3: unique leading-whitespace / indentation-tolerant whole-line match
	const searchLines = oldNorm.split("\n");
	const searchTrimmed = searchLines.map((l) => normalizeForFuzzyMatch(l).trim());
	if (searchTrimmed.every((l) => l.length === 0)) {
		return { ok: false, kind: "not_found" };
	}
	const fileTrimmed = spans.map((s) => normalizeForFuzzyMatch(s.text).trim());
	const lineMatches: number[] = [];
	for (let i = 0; i + searchTrimmed.length <= fileTrimmed.length; i++) {
		let allMatch = true;
		for (let j = 0; j < searchTrimmed.length; j++) {
			if (fileTrimmed[i + j] !== searchTrimmed[j]) {
				allMatch = false;
				break;
			}
		}
		if (allMatch) lineMatches.push(i);
	}
	if (lineMatches.length === 1) {
		const firstLineIdx = lineMatches[0]!;
		const lastLineIdx = firstLineIdx + searchTrimmed.length - 1;
		let start = spans[firstLineIdx]!.start;
		let end = spans[lastLineIdx]!.contentEnd;
		const matchedFileLines = spans.slice(firstLineIdx, lastLineIdx + 1).map((s) => s.text);
		const adjustedNew = block.deleteLines ? "" : adjustReplacementIndent(searchLines, matchedFileLines, newNorm);
		if (block.deleteLines) ({ start, end } = expandWholeLineDeletion(lfText, start, end));
		return { ok: true, start, end, newText: adjustedNew, kind: "indent" };
	}
	if (lineMatches.length > 1) {
		return {
			ok: false,
			kind: "duplicate",
			count: lineMatches.length,
			lines: lineMatches.map((idx) => spans[idx]!.lineNumber),
		};
	}

	return { ok: false, kind: "not_found" };
}

function mapFuzzyRangeToOriginal(
	origSpans: readonly LineSpan[],
	fuzzySpans: readonly LineSpan[],
	fuzzyStart: number,
	fuzzyEnd: number,
): { start: number; end: number } | undefined {
	if (origSpans.length !== fuzzySpans.length) return undefined;
	let startLine = -1;
	for (let i = 0; i < fuzzySpans.length; i++) {
		const s = fuzzySpans[i]!;
		if (fuzzyStart >= s.start && fuzzyStart <= s.end) {
			if (fuzzyStart === s.end && i + 1 < fuzzySpans.length) continue;
			startLine = i;
			break;
		}
	}
	if (startLine === -1) return undefined;

	let endLine = startLine;
	while (endLine < fuzzySpans.length && fuzzySpans[endLine]!.end < fuzzyEnd) {
		endLine++;
	}
	if (endLine >= fuzzySpans.length) return undefined;

	const startColFuzzy = fuzzyStart - fuzzySpans[startLine]!.start;
	const endColFuzzy = fuzzyEnd - fuzzySpans[endLine]!.start;
	const origStartSpan = origSpans[startLine]!;
	const origEndSpan = origSpans[endLine]!;

	// Whole-line or line-start / line-end alignment (covers 99% of SEARCH/REPLACE blocks).
	const start =
		startColFuzzy === 0
			? origStartSpan.start
			: origStartSpan.start + Math.min(startColFuzzy, origStartSpan.text.length);
	const end =
		endColFuzzy >= fuzzySpans[endLine]!.text.length
			? endColFuzzy > fuzzySpans[endLine]!.text.length
				? origEndSpan.end
				: origEndSpan.contentEnd
			: origEndSpan.start + Math.min(endColFuzzy, origEndSpan.text.length);

	return { start, end };
}

/** Bigram Dice similarity in [0, 1] for fast nearest-match line scoring. */
function bigramSimilarity(a: string, b: string): number {
	if (a === b) return 1;
	if (a.length < 2 || b.length < 2) return 0;
	const counts = new Map<string, number>();
	for (let i = 0; i < a.length - 1; i++) {
		const bg = a.slice(i, i + 2);
		counts.set(bg, (counts.get(bg) ?? 0) + 1);
	}
	let overlap = 0;
	for (let i = 0; i < b.length - 1; i++) {
		const bg = b.slice(i, i + 2);
		const c = counts.get(bg);
		if (c && c > 0) {
			overlap++;
			counts.set(bg, c - 1);
		}
	}
	return (2 * overlap) / (a.length - 1 + (b.length - 1));
}

function lineSimilarity(a: string, b: string): number {
	const ta = normalizeForFuzzyMatch(a).trim();
	const tb = normalizeForFuzzyMatch(b).trim();
	if (ta === tb) return ta.length === 0 ? 0.5 : 1;
	if (ta.length === 0 || tb.length === 0) return 0;
	return bigramSimilarity(ta, tb);
}

/**
 * Find the closest contiguous window in `spans` to `oldText` and format a compact diagnostic
 * showing line numbers and the differing lines.
 */
function formatNearestMatch(spans: readonly LineSpan[], oldText: string): string {
	if (spans.length === 0) return "";
	const searchLines = normalizeToLF(oldText).split("\n");
	const winLen = searchLines.length;
	if (winLen === 0 || winLen > spans.length) return "";

	// Pick candidate start indices: all starts for small files, or anchored around top line hits for large files.
	const candidates = new Set<number>();
	const maxStart = spans.length - winLen;
	if (maxStart <= 400) {
		for (let i = 0; i <= maxStart; i++) candidates.add(i);
	} else {
		// Choose up to 3 longest non-empty search lines as anchors.
		const anchors = searchLines
			.map((text, offset) => ({ text: normalizeForFuzzyMatch(text).trim(), offset }))
			.filter((x) => x.text.length > 0)
			.sort((a, b) => b.text.length - a.text.length)
			.slice(0, 3);
		for (const anchor of anchors) {
			const scored: { idx: number; score: number }[] = [];
			for (let i = 0; i < spans.length; i++) {
				const s = lineSimilarity(anchor.text, spans[i]!.text);
				if (s >= 0.45) scored.push({ idx: i, score: s });
			}
			scored.sort((a, b) => b.score - a.score);
			for (const hit of scored.slice(0, 15)) {
				const start = hit.idx - anchor.offset;
				if (start >= 0 && start <= maxStart) candidates.add(start);
			}
		}
	}

	let bestStart = -1;
	let bestScore = 0;
	for (const start of candidates) {
		let sum = 0;
		for (let j = 0; j < winLen; j++) {
			sum += lineSimilarity(searchLines[j]!, spans[start + j]!.text);
		}
		const score = sum / winLen;
		if (score > bestScore) {
			bestScore = score;
			bestStart = start;
		}
	}

	if (bestStart === -1 || bestScore < 0.45) return "";

	const startLineNum = spans[bestStart]!.lineNumber;
	const endLineNum = spans[bestStart + winLen - 1]!.lineNumber;
	const pct = Math.round(bestScore * 100);
	const header =
		winLen === 1
			? `    closest match at line ${startLineNum} (${pct}% similar):`
			: `    closest match at lines ${startLineNum}-${endLineNum} (${pct}% similar):`;

	const diffLines: string[] = [header];
	let shownDiffs = 0;
	const maxDiffs = 6;
	for (let j = 0; j < winLen; j++) {
		const sLine = searchLines[j]!;
		const fSpan = spans[bestStart + j]!;
		if (sLine !== fSpan.text) {
			if (shownDiffs < maxDiffs) {
				diffLines.push(`      ${fSpan.lineNumber} | file:   ${fSpan.text}`);
				diffLines.push(`      ${" ".repeat(String(fSpan.lineNumber).length)} | search: ${sLine}`);
			}
			shownDiffs++;
		}
	}
	if (shownDiffs > maxDiffs) {
		diffLines.push(`      … and ${shownDiffs - maxDiffs} more differing line(s)`);
	}
	return `\n${diffLines.join("\n")}`;
}

/**
 * Apply replacements matched in LF-normalized content back to the original content,
 * preserving BOM and per-line CRLF/LF line endings (mirrors Pi's `applyReplacementsToOriginal`).
 */
export function applyReplacementsPreservingFormat(
	raw: string,
	replacements: readonly Pick<ResolvedReplacement, "matchIndex" | "matchLength" | "newText">[],
): string {
	const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
	const original = bom ? raw.slice(1) : raw;

	const sorted = [...replacements].sort((a, b) => a.matchIndex - b.matchIndex);
	let crlfBefore = 0;
	let nextCrlf = original.indexOf("\r\n");
	const toOriginal = (offset: number): number => {
		while (nextCrlf !== -1 && nextCrlf - crlfBefore < offset) {
			crlfBefore++;
			nextCrlf = original.indexOf("\r\n", nextCrlf + 2);
		}
		return offset + crlfBefore;
	};

	const lineEndingAt = (offset: number): string => {
		let lf = original.indexOf("\n", offset);
		if (lf === -1) lf = original.lastIndexOf("\n", offset);
		if (lf === -1) return original.includes("\r") ? "\r" : "\n";
		return original[lf - 1] === "\r" ? "\r\n" : "\n";
	};

	const parts: string[] = [];
	let endsWithCr = false;
	const push = (part: string) => {
		if (part.length === 0) return;
		if (endsWithCr && part[0] === "\n") parts.push("\n");
		parts.push(part);
		endsWithCr = part[part.length - 1] === "\r";
	};

	let pos = 0;
	for (const r of sorted) {
		const start = toOriginal(r.matchIndex);
		push(original.slice(pos, start));
		const ending = lineEndingAt(start);
		push(ending === "\n" ? r.newText : r.newText.replaceAll("\n", ending));
		pos = toOriginal(r.matchIndex + r.matchLength);
	}
	push(original.slice(pos));
	return `${bom}${parts.join("")}`;
}

/**
 * Validate every block of one file without stopping at the first failure.
 * Returns either the full set of resolved edits + next file content, or every error with
 * nearest-match diagnostics.
 */
export function validateFileEdits(path: string, blocks: readonly Block[]): ValidateFileResult {
	if (!existsSync(path)) {
		return {
			ok: false,
			path,
			before: "",
			errors: [
				`Could not edit file: ${path} (no such file: a path line holds only the file's path, relative to the shell's current directory or the repository root)`,
			],
		};
	}

	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch (error) {
		return {
			ok: false,
			path,
			before: "",
			errors: [`Could not read file: ${error instanceof Error ? error.message : String(error)}`],
		};
	}

	const body = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
	const lfText = normalizeToLF(body);
	const spans = getLineSpans(lfText);

	const errors: string[] = [];
	const replacements: ResolvedReplacement[] = [];

	for (let i = 0; i < blocks.length; i++) {
		const block = blocks[i]!;
		const label = blocks.length === 1 ? `the text` : `edits[${i}]`;
		const snippet = previewText(block.oldText);
		if (block.oldText.length === 0) {
			errors.push(`${label}.oldText must not be empty.`);
			continue;
		}
		const match = locateBlock(lfText, spans, block);
		if (!match.ok) {
			if (match.kind === "duplicate") {
				const lineList = match.lines.slice(0, 8).join(", ") + (match.lines.length > 8 ? ", …" : "");
				errors.push(
					`Found ${match.count} occurrences of ${label} ("${snippet}") at lines ${lineList}. Provide more surrounding context to make it unique.`,
				);
			} else {
				const nearest = formatNearestMatch(spans, block.oldText);
				errors.push(`Could not find ${label} ("${snippet}").${nearest}`);
			}
			continue;
		}
		const matchedOldText = lfText.slice(match.start, match.end);
		replacements.push({
			editIndex: i,
			matchIndex: match.start,
			matchLength: match.end - match.start,
			matchedOldText,
			newText: match.newText,
			kind: match.kind,
		});
	}

	if (errors.length > 0) {
		return { ok: false, path, before: raw, errors };
	}

	// Check for overlapping replacements.
	const sorted = [...replacements].sort((a, b) => a.matchIndex - b.matchIndex);
	for (let i = 1; i < sorted.length; i++) {
		const prev = sorted[i - 1]!;
		const cur = sorted[i]!;
		if (prev.matchIndex + prev.matchLength > cur.matchIndex) {
			errors.push(
				`edits[${prev.editIndex}] and edits[${cur.editIndex}] overlap (lines ${lineNumberAt(lfText, prev.matchIndex)}-${lineNumberAt(lfText, prev.matchIndex + prev.matchLength)}). Merge them into one block or target disjoint regions.`,
			);
		}
	}
	if (errors.length > 0) {
		return { ok: false, path, before: raw, errors };
	}

	const nextContent = applyReplacementsPreservingFormat(raw, sorted);
	if (nextContent === raw) {
		return {
			ok: false,
			path,
			before: raw,
			errors: [`No changes made to ${path}. The replacement produced identical content.`],
		};
	}

	const fuzzyFull = normalizeForFuzzyMatch(lfText);
	const edits: Edit[] = replacements.map((r) => {
		let oldText = r.matchedOldText;
		let newText = r.newText;
		// A whole-line indent-tolerant match can occasionally appear as a substring inside another line
		// (e.g. `foo()` inside `bar(foo())`). Expand with surrounding newlines when non-overlapping so
		// Pi's substring-based `edit` tool also locates it uniquely.
		if (r.kind === "indent" && findAllOccurrences(fuzzyFull, normalizeForFuzzyMatch(oldText)).length > 1) {
			const prevEnd = sorted.reduce((acc, o) => (o.matchIndex + o.matchLength <= r.matchIndex ? Math.max(acc, o.matchIndex + o.matchLength) : acc), -1);
			const nextStart = sorted.reduce((acc, o) => (o.matchIndex >= r.matchIndex + r.matchLength ? Math.min(acc, o.matchIndex) : acc), lfText.length + 1);
			let s = r.matchIndex;
			let e = r.matchIndex + r.matchLength;
			if (s > 0 && lfText[s - 1] === "\n" && s - 1 >= prevEnd) {
				s -= 1;
				oldText = `\n${oldText}`;
				newText = `\n${newText}`;
			}
			if (e < lfText.length && lfText[e] === "\n" && e + 1 <= nextStart) {
				e += 1;
				oldText = `${oldText}\n`;
				newText = `${newText}\n`;
			}
		}
		return { oldText, newText };
	});
	const tolerantMatches = replacements.filter((r) => r.kind !== "exact").length;
	return { ok: true, path, before: raw, edits, replacements, nextContent, tolerantMatches };
}
