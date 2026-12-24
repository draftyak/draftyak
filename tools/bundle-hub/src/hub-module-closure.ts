import { TextDecoder } from "node:util";
import { parse } from "@babel/parser";

const stageRoot = new URL("file:///__draftyak_staged_hub__/");
const invalidClosure = "Invalid staged Hub relative module closure";

/** A controlled diagnostic which never includes staged source or parser output. */
export class HubModuleClosureError extends Error {
	constructor() {
		super(invalidClosure);
		this.name = "HubModuleClosureError";
	}
}

function invalid(): never {
	throw new HubModuleClosureError();
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function literal(value: unknown): string | undefined {
	const node = record(value);
	if (node?.type === "StringLiteral" && typeof node.value === "string") return node.value;
	if (
		node?.type === "TemplateLiteral" &&
		Array.isArray(node.expressions) &&
		node.expressions.length === 0 &&
		Array.isArray(node.quasis) &&
		node.quasis.length === 1
	) {
		const text = record(record(node.quasis[0])?.value)?.cooked;
		if (typeof text === "string") return text;
	}
	return undefined;
}

function references(ast: unknown): readonly string[] {
	const found = new Set<string>();
	const pending: unknown[] = [ast];
	while (pending.length) {
		const value = pending.pop();
		if (Array.isArray(value)) {
			for (const child of value) pending.push(child);
			continue;
		}
		const node = record(value);
		if (!node) continue;
		if (
			node.type === "ImportDeclaration" ||
			node.type === "ExportNamedDeclaration" ||
			node.type === "ExportAllDeclaration" ||
			node.type === "ImportExpression"
		) {
			const source = literal(node.source);
			if (source !== undefined) found.add(source);
		}
		for (const child of Object.values(node)) {
			if (child !== null && typeof child === "object") pending.push(child);
		}
	}
	return [...found];
}

function moduleUrl(file: string): URL {
	const parts = file.split("/");
	if (
		file.includes("\\") ||
		file.includes("\0") ||
		parts.some((part) => part === "" || part === "." || part === "..")
	)
		invalid();
	return new URL(parts.map((part) => encodeURIComponent(part)).join("/"), stageRoot);
}

function relativeTarget(source: string, importer: URL): string | undefined {
	if (
		source !== "." &&
		source !== ".." &&
		!source.startsWith("./") &&
		!source.startsWith("../") &&
		!source.startsWith(".\\") &&
		!source.startsWith("..\\")
	)
		return undefined;
	const query = source.indexOf("?");
	const fragment = source.indexOf("#");
	const pathEnd = Math.min(
		query < 0 ? source.length : query,
		fragment < 0 ? source.length : fragment,
	);
	const path = source.slice(0, pathEnd);
	if (path.includes("\\") || /%(?:2f|5c)/i.test(path)) invalid();
	const target = new URL(source, importer);
	if (
		target.protocol !== stageRoot.protocol ||
		target.host !== stageRoot.host ||
		/%(?:2f|5c)/i.test(target.pathname)
	)
		invalid();
	const decoded = decodeURIComponent(target.pathname);
	if (
		!decoded.startsWith(stageRoot.pathname) ||
		decoded.includes("\\") ||
		decoded.includes("\0") ||
		decoded.endsWith("/")
	)
		invalid();
	// URL resolution removes dot segments; repeated file-path separators name the same file.
	const parts = decoded.slice(stageRoot.pathname.length).split("/").filter(Boolean);
	if (!parts.length || parts.some((part) => part === "." || part === "..")) invalid();
	return parts.join("/");
}

function javascript(file: string): boolean {
	return file.endsWith(".mjs") || file.endsWith(".js") || file.endsWith(".cjs");
}

/**
 * Check the entry's reachable literal relative imports without evaluation or direct filesystem access.
 * Membership is declared metadata; byte lookups may load and verify content lazily. Each reachable
 * target is fetched once, and unreachable files are never fetched.
 * Static imports/re-exports and literal dynamic imports are checked. Bare, absolute, nonliteral
 * and CommonJS require references are outside this partial check; other asset types need only exist.
 * This does not establish module-format compatibility or an executable installed Hub.
 */
export function assertHubRelativeImports(
	files: Pick<ReadonlyMap<string, Uint8Array>, "has" | "get">,
	entry = "hub.mjs",
): void {
	try {
		const pending = [entry];
		const scheduled = new Set<string>(pending);
		const decoder = new TextDecoder("utf-8", { fatal: true });
		while (pending.length) {
			const file = pending.pop();
			if (file === undefined) continue;
			const importer = moduleUrl(file);
			if (!files.has(file)) invalid();
			const bytes = files.get(file);
			if (!(bytes instanceof Uint8Array)) invalid();
			const sourceType = file.endsWith(".mjs")
				? "module"
				: file.endsWith(".cjs")
					? "commonjs"
					: "unambiguous";
			const source = decoder.decode(bytes);
			const options = {
				createImportExpressions: true,
				errorRecovery: false,
				attachComment: false,
				plugins: [],
			};
			let ast: unknown;
			try {
				ast = parse(source, { ...options, sourceType });
			} catch (error) {
				if (!file.endsWith(".js")) throw error;
				// Package scope is not inferred here; accept either valid JavaScript module form.
				ast = parse(source, { ...options, sourceType: "commonjs" });
			}
			for (const reference of references(ast)) {
				const target = relativeTarget(reference, importer);
				if (target === undefined) continue;
				if (!files.has(target)) invalid();
				if (scheduled.has(target)) continue;
				scheduled.add(target);
				if (javascript(target)) pending.push(target);
				else if (!(files.get(target) instanceof Uint8Array)) invalid();
			}
		}
	} catch {
		throw new HubModuleClosureError();
	}
}
