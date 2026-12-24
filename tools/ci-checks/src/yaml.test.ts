import { afterAll, describe, expect, it } from "vitest";
import { sourceCopies } from "../test/source-copies.ts";
import { parseYaml } from "./yaml.ts";

const source = `name: ci # the name
on:
  push:
    branches: [main, 'spikes-run/**']
jobs:
  a:
    steps:
    - uses: owner/repo@abc # v1
      with:
        n: 0
        on: false
        q: "a \\"b\\""
        s: 'it''s # no'
        e:
      run: |
        echo "\${{ env.X }}"

        # script
`;
// Each document has a literal block with a line of blanks one space past its indentation on the given
// line, which YAML reads as a space of the block's text (a: "m2\n ", "x\n \ny\n") or refuses.
const onePast = [
	["one space past the indentation after the text", "a: |-\n  m2\n   \nb: 1", 3],
	["one space past the indentation between texts", "a: |\n  x\n   \n  y\n", 3],
	["one space past the indentation before the text", "a: |\n   \n  x\n", 2],
	["one space past the indentation in a sequence item", "- |\n  x\n   \n- y", 3],
] as const;
// And with a line of a space and a tab, or a tab and a space, no wider than its indentation, which YAML
// refuses or reads as a tab of the block's text.
const spaceThenTab = [
	["a space and a tab after the text", "a: |-\n  m2\n \t\nb: 1", 3],
	["a space and a tab before the text", "a: |\n \t\n  x\n", 2],
] as const;
const tabThenSpace = [
	["a tab and a space after the text", "a: |-\n  m2\n\t \nb: 1", 3],
	["a tab and a space before the text", "a: |\n\t \n  x\n", 2],
] as const;
// Each document has a comment or a blank line outside a literal block with a tab before its first other
// character on the given line, which some YAML parsers refuse.
const tabLed = [
	["a comment after a tab", "a: 1\n\t# x\nb: 2", 2],
	["a comment after spaces and a tab", "a: 1\n  \t# x\nb: 2", 2],
	["a line of a tab alone", "a: 1\n\t\nb: 2", 2],
	["a comment after a tab on the first line", "\t# x\na: 1", 1],
	["a comment after a tab past a literal block's end", "a: |\n  x\n\t# x\nb: 2", 3],
] as const;
const keepLine = "only literal block scalars (| and |-) are supported";
const unendedLine = "a block scalar on the file's last line must end with a line break";
// Each document has a keep-chomped literal block whose header is on the given line, which YAML reads
// with a line end for each empty line after its text (a: "\n", "m2\n\n").
const keepChomped = [
	["no text", "a: |+\n\nb: 1", 1],
	["its text at the file's end", "b: 1\na: |+\n  m2\n\n", 2],
] as const;
// And a literal block on the file's last line, the given one, with no line break after it, whose text
// YAML parsers read with a line end after it or without one (a: "echo\n" or "echo").
const unended = [
	["its text", "b: 1\na: |\n  echo", 3],
	["its text stripped", "b: 1\na: |-\n  echo", 3],
	["a line of blanks after its text", "b: 1\na: |\n  echo\n  ", 4],
	["no text", "b: 1\na: |", 2],
] as const;
// And both, refused on the header's line.
const keepUnended = [["its text kept", "b: 1\na: |+\n  echo", 2]] as const;

describe("parseYaml", () => {
	it.each([
		["no content", "run: |+\n"],
		["unterminated content", "run: |+\n  echo ok"],
		["one LF", "run: |+\n  echo ok\n"],
		["a trailing blank line", "run: |+\n  echo ok\n\n"],
		["CRLF line breaks", "run: |+\r\n  echo ok\r\n\r\n"],
		["only a blank line", "run: |+\n\n"],
		["no content before the next field", "run: |+\nname: next"],
		["only a blank line before the next field", "run: |+\n\nname: next"],
		["a trailing blank line before the next field", "run: |+\n  echo ok\n\nname: next"],
	])("refuses literal keep content with %s", (_, document) => {
		expect(() => parseYaml(document)).toThrow(`line 1: ${keepLine}`);
	});

	const flowPrefixes = [
		["anchor", "&node"],
		["alias", "*node"],
		["local tag", "!local value"],
		["global tag", "!!str value"],
		["literal block", "|"],
		["literal chomp", "|-"],
		["folded block marker", ">"],
		["folded block", ">-"],
		["directive", "%YAML 1.2"],
		["reserved at sign", "@reserved"],
		["reserved backtick", "`reserved"],
		["explicit key", "? key"],
		["tab-separated key", "?\tkey"],
		["standalone key", "?"],
		["explicit value", ": value"],
		["tab-separated value", ":\tvalue"],
		["standalone value", ":"],
		["sequence entry", "- item"],
		["tab-separated sequence entry", "-\titem"],
		["standalone sequence entry", "-"],
	] as const;

	it.each(flowPrefixes)("refuses unquoted %s in flow sequences", (_, raw) => {
		for (const items of [raw, `${raw}, safe`, `safe, ${raw}, safe`, `safe, ${raw}`]) {
			expect(() => parseYaml(`a: [${items}]`)).toThrow("unsupported flow sequence item");
		}
	});

	it.each(flowPrefixes)("keeps quoted %s as literal flow data", (_, raw) => {
		expect(parseYaml(`a: ['${raw}', ${JSON.stringify(raw)}]`).value).toEqual({ a: [raw, raw] });
	});

	it("preserves ordinary flow scalars and their existing resolution", () => {
		expect(
			parseYaml(
				"a: [ -word, -12, +7, 1.5, -1e2, true, FALSE, null, ~, https://example.invalid/x, word&node, word!tag, word|data, ?word, :word, on, 'true', \"12\" ]",
			).value,
		).toEqual({
			a: [
				"-word",
				-12,
				7,
				1.5,
				"-1e2",
				true,
				false,
				null,
				null,
				"https://example.invalid/x",
				"word&node",
				"word!tag",
				"word|data",
				"?word",
				":word",
				"on",
				"true",
				"12",
			],
		});
	});

	it("preserves empty flow sequences and the existing trailing comma", () => {
		expect(parseYaml("a: []\nb: [one,]").value).toEqual({ a: [], b: ["one"] });
	});

	it.each([
		"a: [[one]]",
		"a: [{b: 1}]",
		"a: [one: two]",
		"a: [one # comment]",
		"a: ['one' two]",
		"a: [one",
		"a: [one,,two]",
	])("preserves flow grammar refusal for %s", (yaml) => {
		expect(() => parseYaml(yaml)).toThrow(SyntaxError);
	});

	it("reads mappings, sequences, flow sequences, scalars and comments", () => {
		const doc = parseYaml(source);
		const step = { n: 0, on: false, q: 'a "b"', s: "it's # no", e: null };
		expect(doc.value).toEqual({
			name: "ci",
			on: { push: { branches: ["main", "spikes-run/**"] } },
			jobs: {
				a: {
					steps: [
						{ uses: "owner/repo@abc", with: step, run: `echo "\${{ env.X }}"\n\n# script\n` },
					],
				},
			},
		});
		expect(parseYaml(source.replaceAll("\n", "\r\n")).value).toEqual(doc.value);
		expect(doc.scalars.find((scalar) => scalar.path.at(-1) === "uses")).toEqual({
			path: ["jobs", "a", "steps", 0, "uses"],
			value: "owner/repo@abc",
			line: 8,
			comment: "v1",
		});
	});

	it.each([
		["an anchor", "a: &x 1"],
		["an alias", "a: *x"],
		["a tag", "a: !!str 1"],
		["a flow mapping", "a: {b: 1}"],
		["a folded scalar", "a: >\n  b"],
		["a multi-line plain scalar", "a: one\n  two"],
		["an unclosed quote", "a: 'one"],
		["': ' in a plain scalar", "a: b: c"],
		["a duplicate key", "a: 1\na: 2"],
		["tab indentation", "a:\n\tb: 1"],
		["uneven indentation", "a:\n  b: 1\n c: 2"],
		["text after a quoted scalar", "a: 'b' c"],
		["a lone CR", "a: 1 #\rb: 2"],
		["a NEL", "a: 1 #\u0085b: 2"],
		["a line separator", "a: 1 # b: 2"],
		["a no-break space before a comment", "a: 1 # b"],
	])("refuses %s", (_, yaml) => {
		expect(() => parseYaml(yaml)).toThrow(SyntaxError);
	});

	const keyForms = [
		["plain", (name: string) => name],
		["double-quoted", (name: string) => `"${name}"`],
		["single-quoted", (name: string) => `'${name}'`],
	] as const;
	// Each document puts the key on the given line.
	const keyPlaces = [
		["with a scalar value", (key: string) => `${key}: write-all`, 1],
		["with a null value", (key: string) => `a: 1\n${key}:`, 2],
		["with a mapping value", (key: string) => `${key}:\n  permissions: write-all`, 1],
		["with a flow sequence value", (key: string) => `${key}: [a, b]`, 1],
		["with a block sequence value", (key: string) => `${key}:\n- a`, 1],
		["with a literal block value", (key: string) => `${key}: |\n  a\n`, 1],
		["with a space before its colon", (key: string) => `${key} : 1`, 1],
		["nested, with a scalar value", (key: string) => `jobs:\n  a:\n    ${key}: write-all`, 3],
		["nested, with a mapping value", (key: string) => `jobs:\n  ${key}:\n    b: 1`, 2],
		["first in a sequence item", (key: string) => `steps:\n- ${key}: 1`, 2],
		["later in a sequence item", (key: string) => `- a: 1\n  ${key}:\n    b: 1`, 2],
	] as const;

	it.each(
		keyForms.flatMap(([form, quote]) =>
			keyPlaces.map(([place, document, line]) => [form, place, quote, document, line] as const),
		),
	)("refuses a %s __proto__ key %s", (_, __, quote, document, line) => {
		expect(() => parseYaml(document(quote("__proto__")))).toThrow(
			`line ${line}: __proto__ keys are not supported`,
		);
		expect(JSON.stringify(parseYaml(document(quote("constructor"))).value)).toContain(
			'"constructor":',
		);
	});

	it.each(keyForms)(
		"refuses a repeated %s __proto__ key before the duplicate check",
		(_, quote) => {
			const document = (key: string): string => `${key}:\n  a: 1\n${key}:\n  b: 2`;
			expect(() => parseYaml(document(quote("__proto__")))).toThrow(
				"line 1: __proto__ keys are not supported",
			);
			expect(() => parseYaml(document(quote("constructor")))).toThrow(
				"line 3: duplicate key constructor",
			);
		},
	);

	// Each document puts `sep` before a value on the given line and, without a tab there, reads as
	// the given value.
	const tabbed = [
		[
			"an event",
			(sep: string) => `on: ${sep}pull_request_target`,
			1,
			{ on: "pull_request_target" },
		],
		["another event", (sep: string) => `on: ${sep}workflow_run`, 1, { on: "workflow_run" }],
		[
			"a flow sequence",
			(sep: string) => `on: ${sep}[push, workflow_run]`,
			1,
			{ on: ["push", "workflow_run"] },
		],
		[
			"a flow sequence with push",
			(sep: string) => `on: ${sep}[push, pull_request]`,
			1,
			{ on: ["push", "pull_request"] },
		],
		[
			"a block sequence item",
			(sep: string) => `on:\n  - ${sep}pull_request_target`,
			2,
			{ on: ["pull_request_target"] },
		],
		["a mapping in a sequence item", (sep: string) => `- ${sep}a: b`, 1, [{ a: "b" }]],
		["a comment in a sequence item", (sep: string) => `- ${sep}# b`, 1, [null]],
		[
			"a later value in a sequence item",
			(sep: string) => `- a: 1\n  b: ${sep}c`,
			2,
			[{ a: 1, b: "c" }],
		],
		["a quoted scalar", (sep: string) => `a: ${sep}'b'`, 1, { a: "b" }],
		["a literal block", (sep: string) => `a: ${sep}|\n  b\n`, 1, { a: "b\n" }],
		["a comment", (sep: string) => `a: ${sep}# b`, 1, { a: null }],
		["a value after several spaces", (sep: string) => `a:   ${sep}b`, 1, { a: "b" }],
		["a quoted key's value", (sep: string) => `"a": ${sep}b`, 1, { a: "b" }],
	] as const;

	it.each(tabbed)("refuses a tab before %s", (_, document, line, value) => {
		expect(() => parseYaml(document("\t"))).toThrow(
			`line ${line}: tabs before a value are not supported`,
		);
		expect(parseYaml(document("")).value).toEqual(value);
	});

	it.each([
		[
			"a flow mapping",
			(sep: string) => `on: ${sep}{pull_request_target}`,
			"unsupported YAML syntax",
		],
		[
			"a nested sequence",
			(sep: string) => `- ${sep}- a`,
			"nested compact sequences are not supported",
		],
	] as const)("refuses %s with or without a tab before it", (_, document, refusal) => {
		expect(() => parseYaml(document("\t"))).toThrow(
			"line 1: tabs before a value are not supported",
		);
		expect(() => parseYaml(document(""))).toThrow(`line 1: ${refusal}`);
	});

	// Each document puts `sep` after a key's colon on line 1 and, with a space there, reads as the
	// given value.
	it.each([
		[
			"a key in a sequence item",
			(sep: string) => `- uses:${sep}a/b@c`,
			[{ uses: "a/b@c" }],
			"tabs before a value are not supported",
		],
		[
			"a key and a space in a sequence item",
			(sep: string) => `- run :${sep}echo`,
			[{ run: "echo" }],
			"tabs before a value are not supported",
		],
		["a key in a mapping", (sep: string) => `a:${sep}b`, { a: "b" }, "expected `key: value`"],
	] as const)("refuses a tab after the colon of %s", (_, document, value, refusal) => {
		expect(() => parseYaml(document("\t"))).toThrow(`line 1: ${refusal}`);
		expect(parseYaml(document(" ")).value).toEqual(value);
	});

	// Each document puts `sep` after an indicator on line 1.
	it.each([
		[
			"a key in a plain scalar",
			(sep: string) => `a: b:${sep}c`,
			"plain scalars can't contain ': '",
			"tabs before a value are not supported",
		],
		[
			"a key in a flow sequence item",
			(sep: string) => `a: [b:${sep}c]`,
			"unsupported flow sequence item",
			"unsupported flow sequence item",
		],
		[
			"a key without a value in a flow sequence item",
			(sep: string) => `a: [b:${sep}]`,
			"unsupported flow sequence item",
			"unsupported flow sequence item",
		],
		[
			"a sequence entry as a value",
			(sep: string) => `a: -${sep}b`,
			"unsupported YAML syntax",
			"unsupported YAML syntax",
		],
		[
			"a nested sequence entry",
			(sep: string) => `- -${sep}a`,
			"nested compact sequences are not supported",
			"unsupported YAML syntax",
		],
	] as const)("refuses %s with a space or a tab after it", (_, document, withSpace, withTab) => {
		expect(() => parseYaml(document(" "))).toThrow(`line 1: ${withSpace}`);
		expect(() => parseYaml(document("\t"))).toThrow(`line 1: ${withTab}`);
	});

	// Each document has a literal block with a line of blanks on the given line, which YAML reads as
	// more of the block's text (a: "m2\n  ", "m2\n\t", "x\n  \ny\n") or refuses.
	it.each([
		["a space past the indentation after the text", "a: |-\n  m2\n    \nb: 1", 3],
		["a tab after the indentation", "a: |-\n  m2\n  \t\nb: 1", 3],
		["a tab alone", "a: |-\n  m2\n\t\nb: 1", 3],
		["a space past the indentation between texts", "a: |\n  x\n    \n  y", 3],
		["a wider line before the text", "a: |\n      \n  x", 2],
		["a tab before the text", "a: |\n\t\n  x", 2],
		["a tab and no text", "a: |\n\t\nb: 1", 2],
		["a space past the indentation in a sequence item", "- |\n  x\n    \n- y", 3],
		["a space past the indentation and CRLF line ends", "a: |-\r\n  m2\r\n    \r\nb: 1", 3],
		...onePast,
		...spaceThenTab,
		...tabThenSpace,
	] as const)("refuses a literal block's empty line with %s", (_, yaml, line) => {
		expect(() => parseYaml(yaml)).toThrow(
			`line ${line}: a block scalar's empty line may hold only spaces, up to its indentation`,
		);
	});

	it("reads a literal block's empty lines of spaces up to its indentation as empty, as YAML does", () => {
		expect(parseYaml("a: |\n  x\n  \n \n\n  y\nb: 1").value).toEqual({ a: "x\n\n\n\ny\n", b: 1 });
		expect(parseYaml("a: |-\n  m2\n  \nb: 1").value).toEqual({ a: "m2", b: 1 });
		expect(parseYaml("a: |\n  \n  x\n").value).toEqual({ a: "\nx\n" });
		expect(parseYaml("a: |\n      \nb: 1").value).toEqual({ a: "", b: 1 });
		expect(parseYaml("- |\n    x\n   \n- y").value).toEqual(["x\n", "y"]);
	});

	it.each(tabLed)("refuses %s outside a literal block", (_, yaml, line) => {
		expect(() => parseYaml(yaml)).toThrow(`line ${line}: tabs can't indent YAML`);
	});

	it.each([...keepChomped, ...keepUnended])(
		"refuses a keep-chomped literal block with %s",
		(_, yaml, line) => {
			expect(() => parseYaml(yaml)).toThrow(`line ${line}: ${keepLine}`);
		},
	);

	it.each(unended)(
		"refuses a literal block on the file's last line with %s and no line break after it",
		(_, yaml, line) => {
			expect(() => parseYaml(yaml)).toThrow(`line ${line}: ${unendedLine}`);
		},
	);

	it("reads a literal block on the file's last line with a line break after it, as YAML does", () => {
		expect(parseYaml("b: 1\na: |\n  echo\n").value).toEqual({ b: 1, a: "echo\n" });
		expect(parseYaml("b: 1\r\na: |-\r\n  echo\r\n").value).toEqual({ b: 1, a: "echo" });
		expect(parseYaml("b: 1\na: |\n  echo\n\n").value).toEqual({ b: 1, a: "echo\n" });
		expect(parseYaml("b: 1\na: |\n").value).toEqual({ b: 1, a: "" });
	});

	it("keeps tabs inside a value, before a comment and between flow items", () => {
		expect(parseYaml("a: b\tc\nd: e\t# f\ng: [\th,\ti\t]\nj: k:l\tm\nn: [o:p\t]").value).toEqual({
			a: "b\tc",
			d: "e",
			g: ["h", "i"],
			j: "k:l\tm",
			n: ["o:p"],
		});
	});
});

// Each case removes one rule from a copy of the reader and gives the copy forms that rule's own test
// refuses: the reader refuses each, the copy reads it.
describe("parseYaml with one rule removed from a copy", () => {
	const copies = sourceCopies(["tools/ci-checks/src/yaml.ts"]);
	afterAll(() => copies.remove());
	const reads = async (
		change: readonly [string, string],
		rows: readonly (readonly [what: string, yaml: string, line: number])[],
		refusal: string,
	): Promise<void> => {
		const copy = await copies.load<typeof import("./yaml.ts")>(change);
		for (const [what, yaml, line] of rows) {
			expect(() => parseYaml(yaml), what).toThrow(`line ${line}: ${refusal}`);
			expect(() => copy.parseYaml(yaml), what).not.toThrow();
		}
	};
	const blankLine = "a block scalar's empty line may hold only spaces, up to its indentation";

	it("a literal block's line of blanks read as empty one space past its indentation, which reads each such row", async () => {
		await reads(["raw.length > column)", "raw.length > column + 1)"], onePast, blankLine);
	});

	it.each([
		["a tab at its start alone", 'raw.startsWith("\\t")', spaceThenTab],
		["a tab at its end alone", 'raw.endsWith("\\t")', tabThenSpace],
	] as const)(
		"a literal block's line of blanks read for %s, which reads each line with a tab elsewhere",
		async (_, tab, rows) => {
			await reads(['raw.includes("\\t")', tab], rows, blankLine);
		},
	);

	it("a comment or a blank line skipped before its tab is read, which reads each such row", async () => {
		await reads(
			[
				'if (raw.replace(/^ +/, "").startsWith("\\t")) fail(',
				'if (text !== "" && !text.startsWith("#") && raw.replace(/^ +/, "").startsWith("\\t")) fail(',
			],
			tabLed,
			"tabs can't indent YAML",
		);
	});

	// Keep chomping read as the default's, and a block on the file's last line read without a line break.
	const keep = ["/^\\|(-?)(?: +#.*)?$/", "/^\\|([+-]?)(?: +#.*)?$/"] as const;
	const ended = ['if (index === lines.length && lines.at(-1) !== "") {', "if (false) {"] as const;

	it("a keep-chomped literal block read, which reads each such row", async () => {
		await reads(keep, keepChomped, keepLine);
	});

	it("a literal block on the file's last line read with no line break after it, which reads each such row", async () => {
		await reads(ended, unended, unendedLine);
	});

	it("a keep-chomped literal block read, and one on the file's last line with no line break after it, which reads each such row only with both", async () => {
		const copy = await copies.load<typeof import("./yaml.ts")>(keep, ended);
		const keepOnly = await copies.load<typeof import("./yaml.ts")>(keep);
		for (const [what, yaml, line] of keepUnended) {
			expect(() => parseYaml(yaml), what).toThrow(`line ${line}: ${keepLine}`);
			expect(() => keepOnly.parseYaml(yaml), what).toThrow(unendedLine);
			expect(() => copy.parseYaml(yaml), what).not.toThrow();
		}
	});
});
