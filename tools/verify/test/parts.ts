import { readdirSync } from "node:fs";
import path from "node:path";
import {
	describe as block,
	it as single,
	type TestAPI,
	type TestContext,
	type TestOptions,
	afterAll as vitestAfterAll,
	afterEach as vitestAfterEach,
	beforeAll as vitestBeforeAll,
	beforeEach as vitestBeforeEach,
} from "vitest";

// A big test file runs as several, each in a worker of its own. <name>.test.cases.ts holds its cases
// and takes describe, it and the hooks from here; each <name>.<number>.test.ts loads it and calls
// runPart, which registers that file's share of the cases.

interface Block {
	readonly kind: "block";
	readonly name: string;
	readonly body: () => void;
}
interface Step {
	readonly kind: "case" | "hook";
	readonly name: string;
	readonly register: () => void;
}
export type Entry = Block | Step;

// What the module, or the block whose body runs, has added; null once the module's part is taken.
let added: Entry[] | null = [];

function add(entry: Entry): void {
	if (added === null) throw new Error(`${entry.name} came after the part was registered`);
	added.push(entry);
}

// What a block's body adds.
export function entriesOf(body: () => void): Entry[] {
	const outer = added;
	const own: Entry[] = [];
	added = own;
	try {
		body();
	} finally {
		added = outer;
	}
	return own;
}

const hook =
	<Args extends unknown[]>(name: string, register: (...args: Args) => void) =>
	(...args: Args): void =>
		add({ kind: "hook", name, register: () => register(...args) });
export const afterAll: typeof vitestAfterAll = hook("afterAll", vitestAfterAll);
export const afterEach: typeof vitestAfterEach = hook("afterEach", vitestAfterEach);
export const beforeAll: typeof vitestBeforeAll = hook("beforeAll", vitestBeforeAll);
export const beforeEach: typeof vitestBeforeEach = hook("beforeEach", vitestBeforeEach);

export function describe(name: string, body: () => void): void {
	add({ kind: "block", name, body });
}

type Run = (context: TestContext) => unknown;
interface Cases {
	(name: string, run: Run, timeout?: number): void;
	(name: string, options: TestOptions, run: Run): void;
	readonly each: TestAPI["each"];
	readonly for: TestAPI["for"];
}

// Vitest writes a row's place in its table for %# and %$; a row registered alone gets it here.
const titled = (name: string, index: number): string =>
	name.replace(/%[%#$]/g, (mark) =>
		mark === "%%" ? mark : String(mark === "%#" ? index : index + 1),
	);

// Vitest's own it, or one of its variants, called later and once for each case: a table's rows are
// one case each.
type Call = Parameters<TestAPI>;
type Table = (rows: readonly unknown[]) => (...call: unknown[]) => void;
function casesOf(api: Pick<TestAPI, "each" | "for"> & ((...call: Call) => void)): Cases {
	const table =
		(form: "each" | "for", tableOf: Table) =>
		(rows: readonly unknown[], ...values: unknown[]) =>
		(name: string, ...rest: unknown[]): void => {
			if (values.length > 0) throw new Error(`it.${form} takes its rows as an array here`);
			// it.each spreads a row only when every row is an array, which one row alone can't show.
			if (form === "each" && new Set(rows.map(Array.isArray)).size > 1) {
				throw new Error(`"${name}" has rows that are arrays and rows that aren't`);
			}
			for (const [index, row] of rows.entries()) {
				const title = titled(name, index);
				const register = (): void => tableOf([row])(title, ...rest);
				add({ kind: "case", name: title, register });
			}
		};
	return Object.assign(
		(name: string, ...rest: unknown[]): void =>
			add({ kind: "case", name, register: () => api(...([name, ...rest] as Call)) }),
		{
			each: table("each", (rows) => api.each(rows) as ReturnType<Table>) as TestAPI["each"],
			for: table("for", (rows) => api.for(rows) as ReturnType<Table>) as TestAPI["for"],
		},
	);
}

export const it: Cases & Record<"runIf" | "skipIf", (condition: boolean) => Cases> = Object.assign(
	casesOf(single),
	{
		runIf: (condition: boolean): Cases => casesOf(single.runIf(condition)),
		skipIf: (condition: boolean): Cases => casesOf(single.skipIf(condition)),
	},
);

// The entries of one part: each case mine() takes, asked once for every case in order, and the blocks
// that hold one, with their hooks. A block's body runs in every part, so each counts the same cases.
// A block that holds no case in any part stays in each, where Vitest fails it as it does an empty one.
export function shareOf(entries: readonly Entry[], mine: () => boolean): Entry[] {
	return entries.flatMap((entry): readonly Entry[] => {
		if (entry.kind !== "block") return entry.kind === "hook" || mine() ? [entry] : [];
		const inside = entriesOf(entry.body);
		const own = shareOf(inside, mine);
		const onlyHooks = (list: readonly Entry[]): boolean =>
			list.every(({ kind }) => kind === "hook");
		if (onlyHooks(own) && !onlyHooks(inside)) return [];
		return [{ ...entry, body: () => own.forEach(add) }];
	});
}

function register(entries: readonly Entry[]): void {
	for (const entry of entries) {
		if (entry.kind === "block") block(entry.name, () => register(entriesOf(entry.body)));
		else entry.register();
	}
}

const PART = /^(.+)\.(\d+)\.test\.ts$/;

// The part a test file's name gives, and how many there are: the files beside it with the same name,
// which must be numbered from 1 without a gap.
export function partOf(file: string, beside: readonly string[]): { part: number; parts: number } {
	const [, name, number] = PART.exec(file) ?? [];
	const numbers = beside
		.flatMap((entry) => {
			const match = PART.exec(entry);
			return match !== null && match[1] === name ? [Number(match[2])] : [];
		})
		.sort((a, b) => a - b);
	const part = Number(number);
	if (!numbers.includes(part) || numbers.some((value, index) => value !== index + 1)) {
		throw new Error(`${file} isn't one of parts numbered from 1: ${numbers.join(", ") || "none"}`);
	}
	return { part, parts: numbers.length };
}

// Registers the calling file's part of the cases module it loaded: the first file takes the first
// case and each one as many places on as there are files, the second the case after each of those.
export function runPart(file: string): void {
	const { part, parts } = partOf(path.basename(file), readdirSync(path.dirname(file)));
	const entries = added ?? [];
	if (entries.length === 0) throw new Error("no cases module was loaded, or its part is taken");
	let place = 0;
	const own = shareOf(entries, () => place++ % parts === part - 1);
	added = null;
	register(own);
}
