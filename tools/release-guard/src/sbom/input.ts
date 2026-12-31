import { readFileSync, statSync } from "node:fs";
import path from "node:path";

// The system a release is built for, in bundle.json's words.
export interface Target {
	readonly platform: "win" | "linux" | "darwin";
	readonly arch: "x64" | "arm64";
}

const limit = 4 * 1024 * 1024;

export const message = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

export function readBytes(file: string): Buffer {
	const name = path.basename(file);
	const found = statSync(file, { throwIfNoEntry: false });
	if (!found) throw new Error(`missing file: ${name}`);
	if (found.size > limit) throw new Error(`${name} is larger than 4 MiB`);
	return readFileSync(file);
}

/** What `parse` makes of a text file. Parsers quote their input in errors, so name only the file. */
export function readAs(format: string, file: string, parse: (source: string) => unknown): unknown {
	const source = readBytes(file).toString("utf8");
	try {
		return parse(source);
	} catch {
		throw new Error(`invalid ${format}: ${path.basename(file)}`);
	}
}

export const readJson = (file: string): unknown => readAs("JSON", file, JSON.parse);

export function object(value: unknown, what: string): Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value))
		throw new Error(`${what} must be an object`);
	return value as Record<string, unknown>;
}

export function text(value: unknown, what: string): string {
	if (typeof value !== "string" || value === "") throw new Error(`${what} must be a string`);
	return value;
}

export function list(value: unknown, what: string): readonly unknown[] {
	if (!Array.isArray(value)) throw new Error(`${what} must be a list`);
	return value;
}

/** An object with exactly these fields; those in `optional` may be missing. */
export function record(
	value: unknown,
	what: string,
	fields: readonly string[],
	optional: readonly string[] = [],
): Record<string, unknown> {
	const row = object(value, what);
	for (const name of Object.keys(row))
		if (!fields.includes(name)) throw new Error(`${what}: unsupported field ${name}`);
	for (const name of fields)
		if (!optional.includes(name) && !Object.hasOwn(row, name))
			throw new Error(`${what}: ${name} is missing`);
	return row;
}

/** The package URL of one exact version. */
export function purl(type: string, name: string, version: string): string {
	if (!/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(version))
		throw new Error(`${name}: ${version} is not an exact version`);
	const parts = name.split("/").map((part) => encodeURIComponent(part));
	return `pkg:${type}/${parts.join("/")}@${encodeURIComponent(version)}`;
}
