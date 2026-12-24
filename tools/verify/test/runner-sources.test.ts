import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { allRefused, type Library, libraryCopy, moduleRefusals } from "./module-check.ts";
import {
	ALIAS,
	EXEC,
	type Forms,
	only,
	REPO,
	RUNNER_MODULES,
	SPAWN,
	STATUS,
	type Words,
	written,
} from "./runner-modules.ts";
import type { LibraryChange, TempRepo } from "./temp-repo.ts";

// The forms a module takes another's exported runner by (RUNNERS), on synthetic checkouts whose
// runner modules, at the table's paths, start nothing: each is read as the import clause it stands
// for, so a call through it is judged, or it is refused.
const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

// The files refused of `files`, beside the runner modules.
const refused = (files: Readonly<Record<string, string>>, library?: Library): Promise<string[]> =>
	moduleRefusals(repos, { ...RUNNER_MODULES, ...files }, library);

const MADE = 'import { createRequire } from "node:module";\n';
const VI = 'import { vi } from "vitest";\n';

// The names a const binds to a module it loads in place.
const BOUND: Forms = {
	"pattern.ts": ({ git }) => `const { git } = await import(${REPO});\ngit(${git});`,
	"renamed.ts": ({ git }) => `const { git: g } = await import(${REPO});\ng(${git});`,
	"quoted.ts": ({ git }) => `const { "git": g } = await import(${REPO});\ng(${git});`,
	"whole.ts": ({ git }) => `const kit = await import(${REPO});\nkit.git(${git});`,
	"typed.ts": ({ git }) => `const kit: any = await import(${REPO});\nkit.git(${git});`,
	"cast.ts": ({ git }) => `const kit = (await import(${REPO})) as any;\nkit.git(${git});`,
	"paren.ts": ({ git }) => `const kit = await (import(${REPO}));\nkit.git(${git});`,
	"second.ts": ({ git }) => `const a = 1, kit = await import(${REPO});\nkit.git(${git});`,
	"inner.ts": ({ git }) =>
		`export async function f() {\n\tconst { git } = await import(${REPO});\n\tgit(${git});\n}`,
	"other.ts": ({ capture }) => `const m = await import(${SPAWN});\nm.capture(${capture});`,
	"url.ts": ({ git }) =>
		`const kit = await import(new URL(${REPO}, import.meta.url).href);\nkit.git(${git});`,
	"list.ts": ({ git }) =>
		`const [{ main }, { git }] = await Promise.all([import("../m/plain.ts"), import(${REPO})]);\nmain("x");\ngit(${git});`,
	"hole.ts": ({ git }) =>
		`const [, kit] = await Promise.all([import("../m/plain.ts"), import(${REPO})]);\nkit.git(${git});`,
	"made.ts": ({ git }) =>
		`${MADE}const { git } = createRequire(import.meta.url)(${REPO});\ngit(${git});`,
	"made-name.ts": ({ git }) =>
		`${MADE}const load = createRequire(import.meta.url);\nconst kit = load(${REPO});\nkit.git(${git});`,
	"require.cts": ({ capture }) => `const { capture } = require(${SPAWN});\ncapture(${capture});`,
	"require-whole.cts": ({ capture }) => `const m = require(${SPAWN});\nm.capture(${capture});`,
};

// A name bound so in one block, beside an imported or another loaded runner of that name.
const SCOPED: Forms = {
	"beside.ts": ({ git }) =>
		`import { git } from ${REPO};\nexport async function f() {\n\tconst { gitPaths: git } = await import(${REPO});\n\tgit();\n}\ngit(${git});`,
	"head.ts": ({ git }) =>
		`import { git } from ${REPO};\nfor (const { gitPaths: git } = await import(${REPO}); git.length > 9; ) void 0;\ngit(${git});`,
	"near.ts": ({ git }) =>
		`import { gitPaths as git } from ${REPO};\nexport async function f() {\n\tconst { git } = await import(${REPO});\n\t{\n\t\tgit(${git});\n\t}\n}\ngit();`,
};

// Any other use of a module it loads in place.
const LOADED: Forms = {
	"member.ts": ({ git }) => `(await import(${REPO})).git(${git});`,
	"member-name.ts": ({ git }) => `const g = (await import(${REPO})).git;\ng(${git});`,
	"then.ts": ({ git }) => `await import(${REPO}).then(({ git }) => git(${git}));`,
	"value-of.ts": ({ git }) => `await import(${REPO}).valueOf().then((kit) => kit.git(${git}));`,
	"promise.ts": ({ git }) => `const kit = import(${REPO});\n(await kit).git(${git});`,
	"later.ts": ({ git }) => `let kit;\nkit = await import(${REPO});\nkit.git(${git});`,
	"let.ts": ({ git }) => `let kit = await import(${REPO});\nkit.git(${git});`,
	"rest.ts": ({ git }) => `const { ...kit } = await import(${REPO});\nkit.git(${git});`,
	"default.ts": ({ git }) => `const { git = String } = await import(${REPO});\ngit(${git});`,
	"computed.ts": ({ git }) =>
		`const key = String("git");\nconst { [key]: g } = await import(${REPO});\ng(${git});`,
	"thunk.ts": ({ git }) =>
		`export const at = { load: () => import(${REPO}) };\n(await at.load()).git(${git});`,
	"list-whole.ts": ({ git }) =>
		`const kits = await Promise.all([import(${REPO})]);\nkits[0].git(${git});`,
	"list-rest.ts": ({ git }) =>
		`const [...kits] = await Promise.all([import(${REPO})]);\nkits[0].git(${git});`,
	"list-spread.ts": ({ git }) =>
		`const more = [];\nconst [a, kit] = await Promise.all([...more, import(${REPO})]);\nkit.git(${git});\nvoid a;`,
	"list-default.ts": ({ git }) =>
		`const [{ git } = {}] = await Promise.all([import(${REPO})]);\ngit(${git});`,
	"list-settled.ts": ({ git }) =>
		`const [kit] = await Promise.allSettled([import(${REPO})]);\nkit.value.git(${git});`,
	"made-member.ts": ({ git }) => `${MADE}createRequire(import.meta.url)(${REPO}).git(${git});`,
	"equals.cts": ({ capture }) => `import m = require(${SPAWN});\nm.capture(${capture});`,
	"exec-url.ts": ({ exec }) =>
		`const kit = await import(new URL(${EXEC}, import.meta.url).href);\nkit.execSync(${exec});`,
	"actual.test.ts": ({ git }) =>
		`${VI}const kit = await vi.importActual<any>(import(${REPO}));\nkit.git(${git});`,
};

// The same by vi.importActual, which names a module of the test's own folder.
const ACTUAL = (words: Words): Record<string, string> => ({
	"tools/verify/lib/actual.test.ts": `${VI}const m = await vi.importActual<any>("./spawn.ts");\nm.capture(${words.capture});\n`,
	"tools/verify/lib/pattern.test.ts": `${VI}const { capture } = await vi.importActual<any>("./spawn.ts");\ncapture(${words.capture});\n`,
});

// An import clause whose names or comments hold from or a ;, or that follows a default's name.
const CLAUSES: Forms = {
	"as-from.ts": ({ git }) => `import { git as from } from ${REPO};\nfrom(${git});`,
	"beside-from.ts": ({ git }) => `import { gitPaths as from, git } from ${REPO};\ngit(${git});`,
	"whole-from.ts": ({ git }) => `import * as from from ${REPO};\nfrom.git(${git});`,
	"default-from.ts": ({ git }) => `import from, { git } from ${REPO};\ngit(${git});`,
	"comment.ts": ({ git }) => `import * as kit /* ; */ from ${REPO};\nkit.git(${git});`,
	"line-comment.ts": ({ git }) => `import * as kit // ;\n\tfrom ${REPO};\nkit.git(${git});`,
	"default-whole.ts": ({ git }) => `import d, * as kit from ${REPO};\nkit.git(${git});`,
	"default-named.ts": ({ git }) => `import d, { git } from ${REPO};\ngit(${git});`,
	"default-other.ts": ({ capture }) => `import d, { capture } from ${SPAWN};\ncapture(${capture});`,
};

// Modules that take a runner and hand it on, and a cycle and a chain of them.
const HANDED: Readonly<Record<string, string>> = {
	"p/m/clause.ts": `import { git } from ${REPO};\nexport { git };\n`,
	"p/m/clause-as.ts": `import { git } from ${REPO};\nexport { git as run };\n`,
	"p/m/default.ts": `import { git } from ${REPO};\nexport default git;\n`,
	"p/m/default-cast.ts": `import { git } from ${REPO};\nexport default (git as any);\n`,
	"p/m/whole.ts": `import * as kit from ${REPO};\nexport { kit };\n`,
	"p/m/whole-default.ts": `import * as kit from ${REPO};\nexport default kit;\n`,
	"p/m/loaded.ts": `const { git } = await import(${REPO});\nexport { git };\n`,
	"p/m/a.ts": 'export * from "./b.ts";\n',
	"p/m/b.ts": 'export * from "./c.ts";\n',
	"p/m/c.ts": `export * from "./a.ts";\nexport { git } from ${REPO};\n`,
	...Object.fromEntries(
		[1, 2, 3, 4, 5, 6].map((k) => [`p/m/c${k}.ts`, `export * from "./c${k + 1}.ts";\n`]),
	),
	"p/m/c7.ts": `export { git } from ${REPO};\n`,
	"p/m/inner.ts": `export * as kit from ${REPO};\n`,
	"p/m/outer.ts": 'export * as all from "./inner.ts";\n',
};
const FORWARDED: Forms = {
	"clause.ts": ({ git }) => `import { git } from "../m/clause.ts";\ngit(${git});`,
	"clause-as.ts": ({ git }) => `import { run } from "../m/clause-as.ts";\nrun(${git});`,
	"default.ts": ({ git }) => `import git from "../m/default.ts";\ngit(${git});`,
	"default-as.ts": ({ git }) => `import { default as g } from "../m/default.ts";\ng(${git});`,
	"default-cast.ts": ({ git }) => `import g from "../m/default-cast.ts";\ng(${git});`,
	"whole.ts": ({ git }) => `import { kit } from "../m/whole.ts";\nkit.git(${git});`,
	"whole-default.ts": ({ git }) => `import kit from "../m/whole-default.ts";\nkit.git(${git});`,
	"loaded.ts": ({ git }) => `import { git } from "../m/loaded.ts";\ngit(${git});`,
	"cycle.ts": ({ git }) => `import { git } from "../m/a.ts";\ngit(${git});`,
	"chain.ts": ({ git }) => `import { git } from "../m/c1.ts";\ngit(${git});`,
	"inner.ts": ({ git }) => `import * as m from "../m/inner.ts";\nm.kit.git(${git});`,
	"outer.ts": ({ git }) => `import * as m from "../m/outer.ts";\nm.all.kit.git(${git});`,
};

describe("the modules an exported runner is taken from", () => {
	it("judges a call of a name a const binds to a module it loads in place", async () => {
		const files = { ...written(BOUND, ALIAS), ...ACTUAL(ALIAS) };
		expect(await refused(files)).toEqual(allRefused(files));
		expect(await refused({ ...written(BOUND, STATUS), ...ACTUAL(STATUS) })).toEqual([]);
	});

	it("reads a name bound so in its own block alone", async () => {
		const files = written(SCOPED, ALIAS);
		expect(await refused(files)).toEqual(allRefused(files));
		const held = {
			...written(only(SCOPED, "beside.ts", "near.ts"), STATUS),
			"p/test/apart.ts": `export async function f() {\n\tconst { git } = await import(${REPO});\n\tgit(${STATUS.git});\n}\nexport async function g() {\n\tconst { capture: git } = await import(${SPAWN});\n\tgit(${STATUS.capture});\n}\n`,
		};
		expect(await refused(held)).toEqual([]);
	});

	it("refuses any other use of a runner's module it loads in place, whatever its call is given", async () => {
		const files = written(LOADED, STATUS);
		expect(await refused(files)).toEqual(allRefused(files));
	});

	it("holds a type's import of a runner's module, a list's element no name takes, and a load of any other module", async () => {
		const files = {
			"p/test/typeof.ts": `type Kit = typeof import(${REPO});\nexport const kit: Kit | null = null;\n`,
			"p/test/type.ts": `type Paths = import(${REPO}).Paths;\nexport const paths: Paths[] = [];\n`,
			"p/test/dropped.ts": `const [plain] = await Promise.all([import("../m/plain.ts"), import(${REPO})]);\nplain.main("x");\n`,
			"p/test/plain.ts": '(await import("../m/plain.ts")).main("x");\n',
		};
		expect(await refused(files)).toEqual([]);
	});

	it("judges a call of a name whose import clause holds from or a ; before its own from, or follows a default's name", async () => {
		const files = written(CLAUSES, ALIAS);
		expect(await refused(files)).toEqual(allRefused(files));
		expect(await refused(written(CLAUSES, STATUS))).toEqual([]);
	});

	it("judges a call of a runner another module imports and exports, through a cycle and a chain of re-exports, and by a namespace in a namespace", async () => {
		const files = written(FORWARDED, ALIAS);
		expect(await refused({ ...HANDED, ...files })).toEqual(allRefused(files));
		expect(await refused({ ...HANDED, ...written(FORWARDED, STATUS) })).toEqual([]);
	});

	it("refuses a call of the kit's execSync another module imports and exports, or one imports as from", async () => {
		const modules = {
			"p/m/exec-clause.ts": `import { execSync } from ${EXEC};\nexport { execSync };\n`,
			"p/m/exec-default.ts": `import { execSync } from ${EXEC};\nexport default execSync;\n`,
			"p/m/exec-all.ts": `export * from ${EXEC};\n`,
		};
		const files = {
			"p/test/clause.ts": `import { execSync } from "../m/exec-clause.ts";\nexecSync(${ALIAS.exec});\n`,
			"p/test/default.ts": `import run from "../m/exec-default.ts";\nrun(${ALIAS.exec});\n`,
			"p/test/whole.ts": `import * as m from "../m/exec-all.ts";\nm.execSync(${ALIAS.exec});\n`,
			"p/test/as-from.ts": `import { execSync as from } from ${EXEC};\nfrom(${ALIAS.exec});\n`,
		};
		expect(await refused({ ...modules, ...files })).toEqual(allRefused({ ...modules, ...files }));
	});

	it("refuses a call of a name two modules give two different runners", async () => {
		const files = {
			"p/m/both.ts": `export * from ${REPO};\nexport { capture as git } from ${SPAWN};\n`,
			"p/m/two.ts":
				'export { git } from "./both.ts";\nexport { capture as git } from "../../tools/verify/lib/spawn.ts";\n',
			"p/test/one.ts": `import { git } from "../m/both.ts";\ngit(${STATUS.capture});\n`,
			"p/test/two.ts": `import { git } from "../m/two.ts";\ngit(${STATUS.git});\n`,
		};
		expect(await refused(files)).toEqual(["p/test/two.ts: unsupported"]);
	});
});

const IMPORTS = "tools/verify/lib/imports.ts";

// Each rule, a change that takes it out of a copy of the library, and the rows only it refuses.
const RULES: readonly (readonly [
	rule: string,
	change: LibraryChange,
	modules: Readonly<Record<string, string>>,
	files: Readonly<Record<string, string>>,
])[] = [
	[
		"a clause's from is the one a string follows",
		{
			file: IMPORTS,
			from: 'isName(tokens[k], FROM) && tokens[k + 1]?.type === "string";',
			to: "isName(tokens[k], FROM);",
		},
		{},
		written(only(CLAUSES, "whole-from.ts"), ALIAS),
	],
	[
		"a name a const binds to a module it loads in place is an import's",
		{
			file: IMPORTS,
			from: "load.names?.every((name) => bind(space, name)) === true) continue;",
			to: "load.names !== null) continue;",
		},
		{},
		written(BOUND, ALIAS),
	],
	[
		"a name bound so is one in its block alone",
		{
			file: IMPORTS,
			from: "end: around < 0 ? tokens.length : argumentsOf(tokens, around).close,",
			to: "end: tokens.length,",
		},
		{},
		written(only(SCOPED, "beside.ts"), ALIAS),
	],
	[
		"any other use of a runner's module it loads in place is unread",
		{
			file: IMPORTS,
			from: 'items.push({ call: load.kind, why: "unread", tokens: loadText(text, tokens, load) });',
			to: "",
		},
		{},
		written(only(LOADED, "member.ts", "then.ts", "let.ts", "thunk.ts", "equals.cts"), STATUS),
	],
	[
		"a module hands on a runner it imports and exports by its own clause or by default",
		{ file: IMPORTS, from: "if (own.length > 0) {", to: "if (own.length < 0) {" },
		HANDED,
		written(
			only(
				FORWARDED,
				"clause.ts",
				"clause-as.ts",
				"default.ts",
				"default-as.ts",
				"default-cast.ts",
				"whole.ts",
				"whole-default.ts",
				"loaded.ts",
			),
			ALIAS,
		),
	],
	[
		"a cycle's names are handed on until nothing changes",
		{
			file: "tools/verify/lib/references.ts",
			from: "changed = handOn(space, name, value) || changed;",
			to: "handOn(space, name, value);",
		},
		HANDED,
		written(only(FORWARDED, "cycle.ts"), ALIAS),
	],
];

describe("the readers of a runner's module, each taken out of a copy of the library", () => {
	it.each(RULES)(
		"%s",
		async (_rule, change, modules, files) => {
			expect(await refused({ ...modules, ...files })).toEqual(allRefused(files));
			expect(await refused({ ...modules, ...files }, libraryCopy(copies, change))).toEqual([]);
		},
		60_000,
	);
});
