import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import path from "node:path";
import { list, message, readBytes, readJson, record, text } from "./input.ts";

export interface LicenseText {
	// Inside its package, with forward slashes.
	readonly file: string;
	// Of the file with LF line endings, because Node's archive for Windows has others.
	readonly sha256: string;
	readonly text: string;
}

export interface Component {
	// Its package URL, which names it in both files.
	readonly ref: string;
	readonly name: string;
	readonly version: string;
	// An SPDX expression, or empty when the package declares none.
	readonly license: string;
	// Where the source of this exact version can be downloaded.
	readonly source: string;
	readonly texts: readonly LicenseText[];
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

export function licenseText(file: string, bytes: Uint8Array): LicenseText {
	// The name goes into the notices as it is, where a line of its own could read as a component.
	if (/\p{Cc}/u.test(file)) throw new Error(`${JSON.stringify(file)} has a control character`);
	let whole: string;
	try {
		whole = utf8.decode(bytes).replace(/\r\n?/g, "\n");
	} catch {
		throw new Error(`${file} is not UTF-8 text`);
	}
	return {
		file,
		sha256: createHash("sha256").update(whole).digest("hex"),
		text: whole.replace(/^(?:[ \t]*\n)+/, "").trimEnd(),
	};
}

// A word in the name, as in index.js.LICENSE.txt or GPL-3.0.txt, or a folder as in LICENSES/MIT.txt.
const licenseFile =
	/(?<![a-z])(?:(?:un)?licen[cs]es?|attributions?|notices?|[al]?gpl(?:v?\d)?)(?![a-z])|(?<![a-z])copy(?:ing|right)|(?:third|3rd)[-_ .]?party/i;
const licenseFolder = /(?:^|\/)licen[cs]es?\//i;
const codeFile =
	/\.(?:[cm]?[jt]sx?|c|cc|cpp|css|go|h|java|json|kt|map|py|rs|sh|swift|toml|ya?ml)$/i;
// Only these can hold a package's own license; the others may quote someone else's. sqlite3.h opens
// with SQLite's own.
const ownFile = /^(?:un)?licen[cs]e(?![a-z])(?!.*(?:third|3rd)[-_ .]?party)|^copying|^sqlite3\.h$/i;

/**
 * The license and notice files of an unpacked package. Those below its root cover code that the
 * package copied from elsewhere. pnpm adds `node_modules/.bin`, so that folder is left out.
 */
export function licenseTexts(folder: string): LicenseText[] {
	return readdirSync(folder, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() && !codeFile.test(entry.name))
		.map((entry) => path.relative(folder, path.join(entry.parentPath, entry.name)))
		.map((file) => file.replaceAll(path.sep, "/"))
		.filter((file) => licenseFile.test(path.posix.basename(file)) || licenseFolder.test(file))
		.filter((file) => !file.startsWith("node_modules/.bin/"))
		.sort()
		.map((file) => licenseText(file, readBytes(path.join(folder, file))))
		.filter((item) => item.text !== "");
}

const words = (value: string): string => value.toLowerCase().replace(/[^a-z0-9.]+/g, " ");
/** A text as it stands, with the words joined that a line end splits, and without HTML tags. */
const readings = (value: string): string[] =>
	[
		value,
		value.replace(/(?<=[a-z])-\n[^a-z]*(?=[a-z])/gi, ""),
		value.replace(/<[^<>]*>|&#?\w+;/g, " "),
	].map(words);

const bsd = [
	"redistribution and use in source and binary forms, with or without modification, are permitted provided that",
	"redistributions in binary form must reproduce the above copyright notice",
];
const mit =
	"permission is hereby granted, free of charge, to any person obtaining a copy of this software";
// Licenses whose terms are met by printing their text. The phrases show which license a text is, not
// that it is complete or unchanged. Any other license needs an override.
const known: ReadonlyMap<string, readonly string[]> = new Map([
	["0BSD", ["with or without fee is hereby granted. the software is provided"]],
	[
		"Apache-2.0",
		[
			"apache license version 2.0, january 2004",
			"terms and conditions for use, reproduction, and distribution",
			"accepting warranty or additional liability",
		],
	],
	["BSD-2-Clause", bsd],
	["BSD-3-Clause", [...bsd, "endorse or promote products derived from this software"]],
	[
		"CC0-1.0",
		["affirmer hereby overtly, fully, permanently, irrevocably and unconditionally waives"],
	],
	[
		"ISC",
		[
			"with or without fee is hereby granted, provided that the above copyright notice and this permission notice appear in all copies",
		],
	],
	["MIT", [mit, "the above copyright notice and this permission notice"]],
	["MIT-0", [mit]],
	[
		"Unicode-3.0",
		[
			"unicode license v3",
			"any person obtaining a copy of data files and any associated documentation",
		],
	],
	["Unlicense", ["this is free and unencumbered software released into the public domain"]],
	["Zlib", ["the origin of this software must not be misrepresented"]],
	["blessing", ["may you do good and not evil"]],
]);
// Names and clauses of licenses that ask for more than their text. The list can't be complete: a text
// that matches nothing here or above is printed, but not named.
const demanding =
	/(?:general|mozilla|eclipse|gnu(?: lesser| library| affero)?) public licen[cs]e|spdx license identifier (?:[al]?gpl|mpl|epl|cddl|afl)\b|academic free licen[cs]e|common development and distribution licen[cs]e|commons clause|all advertising materials mentioning|shall be used for good not evil/g;

/** Whether an SPDX expression holds when `accepts` decides each license in it. */
function satisfies(expression: string, accepts: (license: string) => boolean): boolean {
	const tokens = expression.match(/[()]|[^ ()]+/g) ?? [];
	const invalid = new Error(`"${expression}" is not an SPDX expression`);
	let at = 0;
	function next(token: string): boolean {
		if (tokens[at] !== token) return false;
		at++;
		return true;
	}
	function id(): string {
		const token = tokens[at++] ?? "";
		if (!/^[A-Za-z0-9][\w.+-]*$/.test(token) || /^(?:AND|OR|WITH)$/.test(token)) throw invalid;
		return token;
	}
	function one(): boolean {
		if (next("(")) {
			const result = either();
			if (!next(")")) throw invalid;
			return result;
		}
		const license = id();
		return accepts(next("WITH") ? `${license} WITH ${id()}` : license);
	}
	function both(): boolean {
		let result = one();
		while (next("AND")) result = one() && result;
		return result;
	}
	function either(): boolean {
		let result = both();
		while (next("OR")) result = both() || result;
		return result;
	}
	const result = either();
	if (at !== tokens.length) throw invalid;
	return result;
}

interface Override {
	readonly license: string;
	readonly sha256: string;
	// A reviewed text kept in vendor/, for a package that ships none.
	readonly text?: LicenseText;
}

/** Reviewed licenses, by package URL. A stored text must still have its recorded hash. */
export function readOverrides(file: string): ReadonlyMap<string, Override> {
	const overrides = new Map<string, Override>();
	for (const item of list(readJson(file), "overrides")) {
		const row = record(item, "override", ["ref", "license", "sha256", "reason", "file"], ["file"]);
		const ref = text(row.ref, "override ref");
		const license = text(row.license, `${ref}: license`);
		const sha256 = text(row.sha256, `${ref}: sha256`);
		text(row.reason, `${ref}: reason`);
		satisfies(license, () => true);
		if (overrides.has(ref)) throw new Error(`${ref} has two overrides`);
		if (row.file === undefined) {
			overrides.set(ref, { license, sha256 });
			continue;
		}
		const name = path.basename(text(row.file, `${ref}: file`));
		const stored = licenseText(name, readBytes(path.join(path.dirname(file), "vendor", name)));
		if (stored.sha256 !== sha256)
			throw new Error(`${ref}: vendor/${name} is not the reviewed text`);
		overrides.set(ref, { license, sha256, text: stored });
	}
	return overrides;
}

/** Throws unless a license file at the component's root backs the license that it declares. */
function requireOwnText({ license, texts }: Component): void {
	if (license === "") throw new Error("declares no license");
	const own = texts
		.filter(({ file }) => ownFile.test(file) && !file.includes("/"))
		.map((item) => words(item.text));
	if (own.length === 0) throw new Error(`declares ${license} but has no license file at its root`);
	const backed = satisfies(license, (id) => {
		const phrases = known.get(id)?.map(words);
		return !!phrases && own.some((item) => phrases.every((phrase) => item.includes(phrase)));
	});
	if (!backed)
		throw new Error(`declares ${license}, which needs a review or isn't what its text says`);
}

/**
 * The component with the license it ships under. Its own text must back the license it declares, and
 * none of its texts may ask for more, unless an override records a review of this exact version.
 */
export function licensed(
	component: Component,
	overrides: ReadonlyMap<string, Override>,
): Component {
	const { texts } = component;
	const override = overrides.get(component.ref);
	if (override) {
		const shipped = override.text ? [...texts, override.text] : texts;
		if (!shipped.some((item) => item.sha256 === override.sha256))
			throw new Error("its license text is not the one reviewed in overrides.json");
		return { ...component, license: override.license, texts: shipped };
	}
	// An override accepts the whole version, so name everything that its review has to cover.
	const problems: string[] = [];
	try {
		requireOwnText(component);
	} catch (error) {
		problems.push(message(error));
	}
	for (const item of texts) {
		const phrases = new Set(readings(item.text).flatMap((read) => read.match(demanding) ?? []));
		if (phrases.size > 0)
			problems.push(`${item.file} says "${[...phrases].join('" and "')}", which needs a review`);
	}
	if (problems.length > 0) throw new Error(problems.join("; "));
	return component;
}
