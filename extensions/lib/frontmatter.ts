// Lightweight YAML frontmatter parser shared by rules, experiments, templates, and agy hooks.
//
// Keeps the exact semantics of Pi's `parseFrontmatter` (UTF-8 BOM strip, CRLF normalization,
// `---` ... `\n---` block parsed with `yaml`) without pulling in the full `@earendil-works/pi-coding-agent`
// barrel on short-lived hook subprocesses.

import { parse } from "yaml";

export interface ParsedFrontmatter<T extends Record<string, unknown> = Record<string, unknown>> {
	frontmatter: T;
	body: string;
}

const stripBom = (value: string): string => (value.startsWith("\uFEFF") ? value.slice(1) : value);
const normalizeNewlines = (value: string): string => value.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

function extractFrontmatter(content: string): { yamlString: string | null; body: string } {
	const normalized = normalizeNewlines(stripBom(content));
	if (!normalized.startsWith("---")) return { yamlString: null, body: normalized };
	const endIndex = normalized.indexOf("\n---", 3);
	if (endIndex === -1) return { yamlString: null, body: normalized };
	return {
		yamlString: normalized.slice(4, endIndex),
		body: normalized.slice(endIndex + 4).trim(),
	};
}

export function parseFrontmatter<T extends Record<string, unknown> = Record<string, unknown>>(content: string): ParsedFrontmatter<T> {
	const { yamlString, body } = extractFrontmatter(content);
	if (!yamlString) return { frontmatter: {} as T, body };
	const parsed = parse(yamlString);
	return { frontmatter: (parsed ?? {}) as T, body };
}

export const stripFrontmatter = (content: string): string => parseFrontmatter(content).body;
