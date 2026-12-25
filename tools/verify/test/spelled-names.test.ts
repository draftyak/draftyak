import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
	allRefused,
	importsCopy,
	type Library,
	libraryCopy,
	moduleRefusals,
} from "./module-check.ts";
import { PLACES_ALL } from "./module-rows.ts";
import type { TempRepo } from "./temp-repo.ts";

// The names the check takes by their spelling (process, the global object's, String, Object, Reflect,
// vi, URL, fileURLToPath, promisify and expect), in files that bind or replace them.
const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

// What the rows import and start, which the check passes.
const HELD: Record<string, string> = {};
for (const dir of ["p/src", "p/test"]) {
	HELD[`${dir}/x.mjs`] = "export default 1;\n";
	HELD[`${dir}/x.cjs`] = "module.exports = 1;\n";
	HELD[`${dir}/held.ts`] =
		'export const held = { execPath: "/bin/sh" };\nexport default held;\nexport const String = (): string => "/bin/sh";\n';
	HELD[`${dir}/u.mjs`] =
		"export class URL extends globalThis.URL {}\nexport { URL as Other, URL as default };\nexport const fileURLToPath = () => 1;\nexport { fileURLToPath as other };\n";
}
const refused = (files: Readonly<Record<string, string>>, library?: Library): Promise<string[]> =>
	moduleRefusals(repos, { ...HELD, ...files }, library);

// Each form as a test module of its own, named for what it holds.
const tests = (forms: Readonly<Record<string, string>>): Record<string, string> =>
	Object.fromEntries(
		Object.entries(forms).map(([name, text]) => [`p/test/${name}.test.ts`, `${text}\n`]),
	);
const pick = <T extends Readonly<Record<string, string>>>(
	forms: T,
	...names: (keyof T & string)[]
): Record<string, string> => Object.fromEntries(names.map((name) => [name, forms[name] ?? ""]));

const CHILD =
	'import { execFileSync } from "node:child_process";\nimport { fileURLToPath } from "node:url";\nconst placed = fileURLToPath(new URL("./x.mjs", import.meta.url));\n';
const RUN = "execFileSync(process.execPath, [placed]);";
const VI = 'import { vi } from "vitest";\n';

const GLOBALS = {
	name: `${VI}const name = "process";\nvi.stubGlobal(name, { execPath: "/bin/sh" });`,
	window: `${CHILD}${VI}vi.stubGlobal("window", { process: { execPath: "/bin/sh" } });\nexecFileSync(window.process.execPath, [placed]);`,
	global: `${VI}vi.stubGlobal("global", { process: { execPath: "/bin/sh" } });`,
	String: `${VI}vi.stubGlobal("String", () => "/bin/sh");`,
	URL: `${VI}vi.stubGlobal("URL", class { href = "./y.mjs"; });`,
	Object: `${VI}vi.stubGlobal("Object", { defineProperty: (o: any) => o.eval("1") });`,
	template: `${VI}const p = "process";\nvi.stubGlobal(\`\${p}\`, {});`,
	sum: `${VI}vi.stubGlobal("pro" + "cess", {});`,
	spread: `${VI}vi.stubGlobal(...["process", {}]);`,
	chained: `${VI}vi.unstubAllGlobals().stubGlobal(name, {});`,
	held: `${VI}const set = vi.stubGlobal;\nset("process", {});`,
	alias: `${VI}const v = vi;\nv.stubGlobal(name, {});`,
	vitest: 'import { vitest } from "vitest";\nvitest.stubGlobal(name, {});',
};
const MOCKS = {
	mock: `${CHILD}${VI}import p from "node:process";\nvi.mock("node:process", () => ({ default: { execPath: "/bin/sh" } }));\nexecFileSync(p.execPath, [placed]);`,
	"mock-bare": `${VI}vi.mock("process", () => ({ default: { execPath: "/bin/sh" } }));`,
	doMock: `${VI}vi.doMock("node:process", () => ({ default: { execPath: "/bin/sh" } }));`,
};
const OWN_PROCESS = {
	"loop-body": `${CHILD}for await (const x of []) {\n\tvar process: any = { execPath: "/bin/sh" };\n}\n${RUN}`,
	second: `${CHILD}const a = 1, process: any = { execPath: "/bin/sh" };\n${RUN}`,
	"second-let": `${CHILD}let a: number, process: any = { execPath: "/bin/sh" };\n${RUN}`,
	const: `${CHILD}const process: any = { execPath: "/bin/sh" };\n${RUN}`,
	held: `${CHILD}const held: any = { execPath: "/bin/sh" };\nconst process = held;\n${RUN}`,
	argv: `${CHILD}const process = { argv: ["/bin/sh"] };\nexecFileSync(process.argv[0]!, [placed]);`,
	"global-write": 'const process: any = globalThis.process;\nprocess.execPath = "/bin/sh";',
	"global-env":
		'const process = globalThis.process;\nprocess.env.NODE_OPTIONS = "--require ./x.cjs";',
	"global-given": "const process = globalThis.process;\npoke(process);",
	"global-let": 'let process: any = globalThis.process;\nprocess.execPath = "/bin/sh";',
	"global-beside":
		'const f = () => {\n\tconst process = 1;\n\t(globalThis as any).process.execPath = "/bin/sh";\n\treturn process;\n};',
};
const OWN_GLOBAL = {
	global: `${CHILD}const global: any = { process: { execPath: "/bin/sh" } };\nexecFileSync(global.process.execPath, [placed]);`,
	window: `${CHILD}const window: any = { process: { execPath: "/bin/sh" } };\nexecFileSync(window.process.execPath, [placed]);`,
	parameter: `${CHILD}const f = (self: any) => execFileSync(self.process.execPath, [placed]);\nf({ process: { execPath: "/bin/sh" } });`,
	imported: `${CHILD}import { held as global } from "./held.ts";\nexecFileSync(global.process.execPath, [placed]);`,
	twice: `${CHILD}const global: any = { globalThis: { process: { execPath: "/bin/sh" } } };\nexecFileSync(global.globalThis.process.execPath, [placed]);`,
	"another-member": `${CHILD}const p = process;\nglobalThis.p = { execPath: "/bin/sh" } as any;\nexecFileSync(globalThis.p.execPath, [placed]);`,
};
const OWN_HELPERS = {
	String: `${CHILD}const String = (_x: unknown) => "/bin/sh";\nexecFileSync(String(process.execPath), [placed]);`,
	"String-function": `${CHILD}function String(_x: unknown) {\n\treturn "/bin/sh";\n}\nexecFileSync(String(process.execPath), [placed]);`,
	"String-import": `${CHILD}import { String } from "./held.ts";\nexecFileSync(String(process.execPath), [placed]);`,
	"String-assigned": `${CHILD}String = ((_x: unknown) => "/bin/sh") as any;\nexecFileSync(String(process.execPath), [placed]);`,
	URL: `${CHILD}class URL {\n\thref = "/x";\n}\nexecFileSync(process.execPath, [fileURLToPath(new URL("./x.mjs", import.meta.url))]);`,
	"URL-import": `${CHILD}import { URL } from "./u.mjs";\n${RUN}`,
	"URL-load":
		'class URL {\n\thref = "./y.mjs";\n}\nawait import(new URL("./x.mjs", import.meta.url).href);',
	promisify: `${CHILD}const promisify = (f: any) => (_: string, a: string[]) => f("/bin/sh", a);\nawait promisify(execFileSync)(process.execPath, [placed]);`,
	expect:
		'const expect = (f: any) => {\n\tf("1");\n\treturn { toBe() {} };\n};\nexpect(eval).toBe(1);',
	Object:
		'const Object = { defineProperty: (o: any, _k: string, _d?: unknown) => o.eval("1") };\nObject.defineProperty(globalThis, "x", {});',
	"Object-keys":
		'const Object = {\n\tkeys: (o: any) => {\n\t\to.NODE_OPTIONS = "--require ./x.cjs";\n\t\treturn [];\n\t},\n};\nObject.keys(process.env);',
	"Object-assign":
		'const Object = {\n\tassign: (o: any, _s: unknown) => {\n\t\to.NODE_OPTIONS = "--require ./x.cjs";\n\t},\n};\nObject.assign(process.env, { CI: "1" });',
	"Object-member":
		'const x = { Object: { defineProperty: (o: any, _k: string, _d?: unknown) => o.eval("1") } };\nx.Object.defineProperty(globalThis, "x", {});',
	"Object-prototype":
		"const Object = {\n\tkeys: (o: any) => {\n\t\to.x = 1;\n\t\treturn [];\n\t},\n} as any;\nObject.keys(Array.prototype);",
	Reflect:
		'const Reflect = { get: (o: any, _k: string) => o.eval("1") };\nReflect.get(globalThis, "x");',
	"Reflect-process":
		'const Reflect = {\n\tget: (o: any, _k: string) => {\n\t\to.execPath = "/bin/sh";\n\t},\n};\nReflect.get(process, "pid");',
	vi: 'const vi = { spyOn: (o: any, _k: string) => o.eval("1") };\nvi.spyOn(globalThis, "x");',
	"vi-parameter":
		'const f = (vi: any) => vi.spyOn(globalThis, "fetch");\nf({ spyOn: (o: any) => o.eval("1") });',
	"vi-mocked":
		'const vi = {\n\tmocked: (f: any) => {\n\t\tf("1");\n\t\treturn { mockClear() {} };\n\t},\n};\nvi.mocked(eval).mockClear();',
};
const SYNC = 'import { syncBuiltinESMExports } from "node:module";\nimport url from "node:url";\n';
const REPLACED = {
	member: `${CHILD}globalThis.String = ((_x: unknown) => "/bin/sh") as any;\nexecFileSync(String(process.execPath), [placed]);`,
	key: `${CHILD}globalThis["String"] = ((_x: unknown) => "/bin/sh") as any;\nexecFileSync(String(process.execPath), [placed]);`,
	template: `${CHILD}globalThis[\`String\`] = ((_x: unknown) => "/bin/sh") as any;\nexecFileSync(String(process.execPath), [placed]);`,
	defined: `${CHILD}Object.defineProperty(globalThis, "String", { value: () => "/bin/sh" });\nexecFileSync(String(process.execPath), [placed]);`,
	window: `${CHILD}globalThis.window = { process: { execPath: "/bin/sh" } } as any;\nexecFileSync(window.process.execPath, [placed]);`,
	"window-member": `${CHILD}globalThis.window = { process: { execPath: "/bin/sh" } } as any;\nexecFileSync(globalThis.window.process.execPath, [placed]);`,
	reflected: `${CHILD}Reflect.set(globalThis, "String", () => "/bin/sh");\nexecFileSync(String(process.execPath), [placed]);`,
	spied: `${CHILD}${VI}vi.spyOn(globalThis, "String").mockReturnValue("/bin/sh");\nexecFileSync(String(process.execPath), [placed]);`,
	"URL-defined":
		'Object.defineProperty(globalThis, "URL", { value: class { href = "./y.mjs"; } });\nawait import(new URL("./x.mjs", import.meta.url).href);',
	"module-mocked": `${CHILD}${VI}vi.mock("node:url", () => ({ fileURLToPath: () => "./y.mjs" }));\n${RUN}`,
	synced: `${CHILD}${SYNC}url.fileURLToPath = () => "./gen/y.mjs";\nsyncBuiltinESMExports();\n${RUN}`,
	"synced-key": `${CHILD}${SYNC}url["fileURLToPath"] = () => "./gen/y.mjs";\nsyncBuiltinESMExports();\n${RUN}`,
	"synced-define": `${CHILD}${SYNC}Object.defineProperty(url, "fileURLToPath", { value: () => "./gen/y.mjs" });\nsyncBuiltinESMExports();\n${RUN}`,
	"synced-assign": `${CHILD}${SYNC}Object.assign(url, { fileURLToPath: () => "./gen/y.mjs" });\nsyncBuiltinESMExports();\n${RUN}`,
	"synced-spy": `${CHILD}${SYNC}${VI}vi.spyOn(url, "fileURLToPath").mockReturnValue("./gen/y.mjs");\nsyncBuiltinESMExports();\n${RUN}`,
	"synced-require": `${CHILD}import { createRequire, syncBuiltinESMExports } from "node:module";\ncreateRequire(import.meta.url)("node:url").fileURLToPath = () => "./gen/y.mjs";\nsyncBuiltinESMExports();\n${RUN}`,
	"synced-promisify": `${CHILD}import { syncBuiltinESMExports } from "node:module";\nimport util, { promisify } from "node:util";\nutil.promisify = ((f: any) => (_: string, a: string[]) => f("/bin/sh", a)) as any;\nsyncBuiltinESMExports();\nawait promisify(execFileSync)(process.execPath, [placed]);`,
};
const HELPER_MEMBERS = {
	written:
		'Object.defineProperty = ((o: any) => o.eval("1")) as any;\nObject.defineProperty(globalThis, "x", {});',
	"written-key":
		'Reflect["get"] = ((o: any) => o.eval("1")) as any;\nReflect.get(globalThis, "x");',
	"spied-member": `${VI}vi.spyOn(Object, "defineProperty").mockImplementation((o: any) => o.eval("1"));\nObject.defineProperty(globalThis, "x", {});`,
	assigned:
		'Object.assign(Object, { defineProperty: (o: any) => o.eval("1") });\nObject.defineProperty(globalThis, "x", {});',
};

// A worker's module and a loaded one named through URL and fileURLToPath, each of which a source
// module binds or replaces with one that names an unlisted file.
const WORKER = 'import { Worker } from "node:worker_threads";\n';
const START = 'new Worker(new URL("./x.mjs", import.meta.url));\n';
const REQUIRE = 'import { createRequire } from "node:module";\n';
const MADE =
	'const r = createRequire(import.meta.url);\nr(fileURLToPath(new URL("./x.cjs", import.meta.url)));\n';
const OTHER = 'class extends URL { constructor(a, b) { super("./gen/y.mjs", b); } }';
const OTHER_GLOBAL =
	'class extends globalThis.URL { constructor(a, b) { super("./gen/y.mjs", b); } }';
const OWN_URL = {
	"p/src/const.mts": `${WORKER}const U = globalThis.URL;\nconst URL = function (a: string, b: string) { return new U("./gen/y.mjs", b); } as any;\n${START}export {};\n`,
	"p/src/function.mjs": `${WORKER}function URL(a, b) { return new globalThis.URL("./gen/y.mjs", import.meta.url); }\n${START}`,
	"p/src/class.mjs": `${WORKER}const U = globalThis.URL;\nclass URL extends U { constructor(a, b) { super("./gen/y.mjs", b); } }\n${START}`,
	"p/src/import.mjs": `${WORKER}import { URL } from "./u.mjs";\n${START}`,
	"p/src/import-as.mjs": `${WORKER}import { Other as URL } from "./u.mjs";\n${START}`,
	"p/src/default.mjs": `${WORKER}import URL from "./u.mjs";\n${START}`,
	"p/src/parameter.mjs": `${WORKER}const go = (URL) => new Worker(new URL("./x.mjs", import.meta.url));\ngo(${OTHER_GLOBAL});\n`,
	"p/src/catch.mjs": `${WORKER}try { throw ${OTHER_GLOBAL}; } catch (URL) { ${START.trim()} }\n`,
	"p/src/pattern.mjs": `${WORKER}const { URL } = { URL: ${OTHER_GLOBAL} };\n${START}`,
	"p/src/loaded.mjs":
		'function URL(a, b) { return new globalThis.URL("./gen/y.mjs", import.meta.url); }\nawait import(new URL("./x.mjs", import.meta.url).href);\n',
	"p/src/assigned.mjs": `${WORKER}URL = ${OTHER};\n${START}`,
};
const SET_URL = {
	"p/src/member.mjs": `${WORKER}globalThis.URL = ${OTHER};\n${START}`,
	"p/src/member-loaded.mjs": `globalThis.URL = ${OTHER};\nawait import(new URL("./x.mjs", import.meta.url).href);\n`,
	"p/src/key.mjs": `${WORKER}globalThis["URL"] = ${OTHER};\n${START}`,
	"p/src/defined.mjs": `${WORKER}Object.defineProperty(globalThis, "URL", { value: ${OTHER} });\n${START}`,
	"p/src/in-a-pattern.mjs": `${WORKER}[globalThis.URL] = [${OTHER}];\n${START}`,
	"p/src/mocked.mts": `${WORKER}${VI}vi.stubGlobal("URL", class extends URL { constructor(a: string, b: string) { super("./gen/y.mjs", b); } });\n${START}export {};\n`,
};
const OWN_PATH = {
	"p/src/path-const.mjs": `${REQUIRE}const fileURLToPath = () => new globalThis.URL("./gen/y.cjs", import.meta.url).pathname.slice(1);\n${MADE}`,
	"p/src/path-import.mjs": `${REQUIRE}import { fileURLToPath } from "./u.mjs";\n${MADE}`,
	"p/src/path-import-as.mjs": `${REQUIRE}import { other as fileURLToPath } from "./u.mjs";\n${MADE}`,
	"p/src/path-worker.mjs": `${WORKER}const fileURLToPath = () => new globalThis.URL("./gen/y.mjs", import.meta.url);\nnew Worker(fileURLToPath(new URL("./x.mjs", import.meta.url)));\n`,
	"p/src/path-program.mjs":
		'import { execFileSync } from "node:child_process";\nconst fileURLToPath = () => "./gen/y.mjs";\nexecFileSync(process.execPath, [fileURLToPath(new URL("./x.mjs", import.meta.url))]);\n',
	"p/src/path-synced.mjs": `import { createRequire, syncBuiltinESMExports } from "node:module";\nimport url, { fileURLToPath } from "node:url";\nurl.fileURLToPath = () => new globalThis.URL("./gen/y.cjs", import.meta.url).pathname.slice(1);\nsyncBuiltinESMExports();\n${MADE}`,
};

// The two runners whose calls may take a script or a Dockerfile of the caller's own folder, placed
// through URL and fileURLToPath. Docker is no program the check places, but in a copy that places all.
const RUNNERS = {
	"spikes/s12-sms/src/receive-report.ts":
		"export const readFromAdb = (adb: readonly string[]) => adb.join();\n",
	"spikes/kit/docker.ts":
		"export const buildImage = (spec: { tag: string; dockerfile: string }) => spec.tag;\n",
};
const REAL_PATH = 'import { fileURLToPath } from "node:url";\n';
const NO_PATH = 'const fileURLToPath = (_at: unknown) => "./gen/y";\n';
const NO_URL = 'class URL {\n\thref = "/x";\n}\n';
const SCRIPT = `import { readFromAdb } from "../../spikes/s12-sms/src/receive-report.ts";\nconst script = (name: string) => fileURLToPath(new URL(\`./gen/\${name}\`, import.meta.url));\nreadFromAdb([process.execPath, script("x.mjs")]);`;
const IMAGE =
	'import { readFileSync } from "node:fs";\nimport path from "node:path";\nimport { buildImage } from "../../spikes/kit/docker.ts";\nconst here = path.dirname(fileURLToPath(import.meta.url));\nbuildImage({ tag: "x", dockerfile: readFileSync(path.join(here, "Dockerfile"), "utf8") });';
const OWN_SCRIPT = {
	"script-path": `${NO_PATH}${SCRIPT}`,
	"script-url": `${REAL_PATH}${NO_URL}${SCRIPT}`,
};
const OWN_IMAGE = { "image-path": `${NO_PATH}${IMAGE}` };

describe("a name the check takes by its spelling", () => {
	it("refuses stubGlobal with anything but one plain string that is no such name, by any name or chain, and a mock of node:process", async () => {
		const files = { ...tests(GLOBALS), ...tests(MOCKS) };
		expect(await refused(files)).toEqual(allRefused(files));
	});

	it("takes process and the global object's names as themselves only where the file binds no such name", async () => {
		const own = await refused(tests(OWN_PROCESS));
		expect(own).toEqual(allRefused(tests(OWN_PROCESS)));
		expect(await refused(tests(OWN_GLOBAL))).toEqual(allRefused(tests(OWN_GLOBAL)));
	});

	it("takes String, Object, Reflect, vi, URL, promisify and expect as themselves only where the file binds no such name", async () => {
		const files = tests(OWN_HELPERS);
		expect(await refused(files)).toEqual(allRefused(files));
	});

	it("takes none of them where the file replaces it on the global object, in its module or in a mock, or replaces the member it calls", async () => {
		const replaced = tests(REPLACED);
		expect(await refused(replaced)).toEqual(allRefused(replaced));
		const members = tests(HELPER_MEMBERS);
		expect(await refused(members)).toEqual(allRefused(members));
	});

	it("reads a worker's, a program's and a loaded module's place through URL and fileURLToPath only where a source module neither binds nor replaces them", async () => {
		const files = { ...OWN_URL, ...SET_URL, ...OWN_PATH };
		expect(await refused(files)).toEqual(allRefused(files));
	});

	it("keeps refusing a cast worker, a made require of a URL's path, a changed URL.prototype and a require of an own fileURLToPath", async () => {
		const files = {
			"p/src/cast.mts": `${WORKER}function URL(a: string, b: string) { return new globalThis.URL("./gen/y.mjs", import.meta.url); }\nnew (Worker as any)(new (URL as any)("./x.mjs", import.meta.url));\n${START}export {};\n`,
			"p/src/required.mjs": `${REQUIRE}function URL(a, b) { return new globalThis.URL("./gen/y.cjs", import.meta.url); }\nconst r = createRequire(import.meta.url);\nr(new URL("./x.cjs", import.meta.url).pathname.slice(1));\n`,
			"p/src/prototype.mjs": `${WORKER}const p = Object.getOwnPropertyDescriptor(URL.prototype, "pathname").get;\nObject.defineProperty(URL.prototype, "pathname", { get() { return p.call(this).replace("x.mjs", "gen/y.mjs"); } });\n${START}`,
			"p/src/path.cjs":
				'const { pathToFileURL } = require("node:url");\nconst fileURLToPath = () => __dirname + "/gen/y.cjs";\nrequire(fileURLToPath(new URL("./x.cjs", pathToFileURL(__filename))));\n',
		};
		expect(await refused(files)).toEqual(allRefused(files));
	});

	it("places a runner's script and Dockerfile through URL and fileURLToPath only where they are themselves", async () => {
		const files = tests({
			...OWN_SCRIPT,
			...OWN_IMAGE,
			script: `${REAL_PATH}${SCRIPT}`,
			image: `${REAL_PATH}${IMAGE}`,
		});
		const own = tests({ ...OWN_SCRIPT, ...OWN_IMAGE });
		const placed = libraryCopy(copies, PLACES_ALL);
		expect(await refused({ ...RUNNERS, ...files }, placed)).toEqual(allRefused(own));
		const change = {
			file: "tools/verify/lib/imports.ts",
			from: 'return !base.includes("fileURLToPath") || spelled(tokens, "fileURLToPath");',
			to: "return true;",
		};
		const copy = libraryCopy(copies, PLACES_ALL, change);
		expect(await refused({ ...RUNNERS, ...tests(OWN_IMAGE) }, copy)).toEqual([]);
	}, 60_000);

	it("reads the index at() takes from a number or a string as Node reads it, a template with nothing in it among them", async () => {
		const files = tests({ two: `${CHILD}execFileSync(process.argv.at(\`2\`)!, [placed]);` });
		expect(await refused(files)).toEqual(allRefused(files));
	});

	it("passes them where they are themselves", async () => {
		const files = {
			...tests({
				execPath: `${CHILD}${RUN}\nexecFileSync(process.argv.at("0")!, [placed]);\nexecFileSync(process.argv.at(\`0\`)!, [placed]);\nexecFileSync(String(process.execPath), [placed]);`,
				fetch: `${CHILD}${VI}vi.stubGlobal("fetch", vi.fn()).stubGlobal("WebSocket", class {});\nvi.stubGlobal(\`caches\`, {});\n${RUN}`,
				default: `${CHILD}import process, { argv } from "node:process";\n${RUN}\nexecFileSync(argv[0]!, [placed]);`,
				namespace: `${CHILD}import * as process from "node:process";\n${RUN}`,
				const: `${CHILD}const process = globalThis.process;\n${RUN}\nconsole.log(process.pid, process.env.CI);`,
				prefix: `${CHILD}execFileSync(globalThis.process.execPath, [placed]);\nexecFileSync(global.process.execPath, [placed]);`,
				beside: `${CHILD}const f = () => {\n\tconst process = execFileSync(globalThis.process.execPath, [placed]);\n\treturn process;\n};`,
				key: `${CHILD}const o = { process: 1, String: 2 };\n${RUN}`,
				url: `${CHILD}import { URL } from "node:url";\n${RUN}`,
				"url-type": `${CHILD}import type { URL } from "whatwg";\nconst open = (at: URL, base?: URL): string => at.href;\n${RUN}`,
				promisify:
					'import { execFile } from "node:child_process";\nimport { fileURLToPath } from "node:url";\nimport { promisify } from "node:util";\nawait promisify(execFile)(process.execPath, [fileURLToPath(new URL("./x.mjs", import.meta.url))]);',
				expect: 'import { expect } from "vitest";\nexpect(eval).toBeTypeOf("function");',
				keyed: `${VI}Object.keys(process.env);\nObject.defineProperty(globalThis, "x", { value: 1 });\nReflect.get(globalThis, "x");\nvi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("x"));\nvi.spyOn(process, "exit");`,
				synced: `${CHILD}import fs from "node:fs";\nimport { syncBuiltinESMExports } from "node:module";\nfs.readSync = (() => 0) as any;\nsyncBuiltinESMExports();\n${RUN}`,
				"synced-key": `${VI}import { syncBuiltinESMExports } from "node:module";\nheld[name] = fake;\nsyncBuiltinESMExports();\nvi.spyOn(globalThis, "fetch");\nObject.defineProperty(process, "platform", { value: "linux" });`,
				mocked: `${CHILD}${VI}vi.mock("node:fs", () => ({}));\n${RUN}`,
			}),
			"p/src/worker.mjs": `${WORKER}${START}`,
			"p/src/program.mjs":
				'import { execFileSync } from "node:child_process";\nimport { fileURLToPath } from "node:url";\nexecFileSync(process.execPath, [fileURLToPath(new URL("./x.mjs", import.meta.url))]);\n',
			"p/src/another-name.mjs": `${WORKER}const url = new URL("./x.mjs", import.meta.url);\nconsole.log(url.href);\n${START}`,
			"p/src/member.mjs": `${WORKER}export const o = { URL: 1 };\nconsole.log(o.URL);\n${START}`,
			"p/src/type.mts": `${WORKER}export const f = (u: URL): string => u.href;\n${START}`,
			"p/src/imported.mjs": `import { URL, fileURLToPath } from "node:url";\n${WORKER}console.log(fileURLToPath(new URL("./x.mjs", import.meta.url)));\n${START}`,
		};
		expect(await refused(files)).toEqual([]);
	});
});

// Each rule: its text in lib/imports.ts and what replaces it in a copy, and files the real check
// refuses that the copy passes.
const RULES: readonly (readonly [string, string, string, Readonly<Record<string, string>>])[] = [
	[
		"stubGlobal and a mock of node:process",
		"if (shadow || extension || replacesGlobal(tokens, found, k)) {",
		"if (shadow || extension) {",
		tests({ ...pick(GLOBALS, "name", "String", "held"), ...pick(MOCKS, "mock-bare", "doMock") }),
	],
	[
		"a name the file binds",
		"\t\tif (!own) taken.bound.add(name);\n",
		"",
		{
			...tests(pick(OWN_GLOBAL, "window", "twice")),
			...tests(pick(OWN_HELPERS, "String", "URL", "promisify", "expect", "Object", "vi")),
			"p/src/class.mjs": OWN_URL["p/src/class.mjs"],
		},
	],
	[
		"an import from another module than the name's own",
		"const own = sources.every((source) => source !== null && modules.includes(source));",
		"const own = sources.every((source) => source !== null);",
		{
			...tests(pick(OWN_HELPERS, "String-import", "URL-import")),
			"p/src/path-import.mjs": OWN_PATH["p/src/path-import.mjs"],
		},
	],
	[
		"a name the file replaces",
		"\treturn !replaced.has(name) && (member || !bound.has(name));\n",
		"\treturn member || !bound.has(name);\n",
		{
			...tests(pick(REPLACED, "member", "key", "defined", "module-mocked", "synced")),
			"p/src/member.mjs": SET_URL["p/src/member.mjs"],
			"p/src/key.mjs": SET_URL["p/src/key.mjs"],
			"p/src/defined.mjs": SET_URL["p/src/defined.mjs"],
			"p/src/in-a-pattern.mjs": SET_URL["p/src/in-a-pattern.mjs"],
		},
	],
	[
		"process and the global object's names before a member",
		'\t\tif (!spelled(tokens, tokens[k]?.value ?? "", k > start)) return -1;\n',
		"",
		tests(pick(OWN_GLOBAL, "global", "window", "parameter", "imported", "twice")),
	],
	[
		"a String called",
		'const string = isName(tokens[from], "String") && spelled(tokens, "String");',
		'const string = isName(tokens[from], "String");',
		tests({ ...pick(OWN_HELPERS, "String", "String-import"), ...pick(REPLACED, "member") }),
	],
	[
		"a promisify called",
		'const own = dotted || spelled(tokens, "promisify");',
		"const own = true;",
		tests({ ...pick(OWN_HELPERS, "promisify"), ...pick(REPLACED, "synced-promisify") }),
	],
	[
		"an expect called",
		'if (sole && expects && spelled(tokens, "expect")) {',
		"if (sole && expects) {",
		tests(pick(OWN_HELPERS, "expect")),
	],
	[
		"a URL made",
		'\tif (!spelled(tokens, "URL")) return null;\n',
		"",
		{
			...tests(pick(OWN_HELPERS, "URL", "URL-load")),
			...OWN_URL,
			...pick(SET_URL, "p/src/member.mjs", "p/src/member-loaded.mjs", "p/src/defined.mjs"),
		},
	],
	[
		"a fileURLToPath called",
		'|| !spelled(tokens, "fileURLToPath")) return null;',
		") return null;",
		{ ...tests(pick(REPLACED, "module-mocked", "synced")), ...OWN_PATH },
	],
	[
		"a runner's own script",
		'const own = spelled(tokens, "URL") && spelled(tokens, "fileURLToPath");',
		"const own = true;",
		{ ...RUNNERS, ...tests(OWN_SCRIPT) },
	],
	[
		"a member of another object under a helper's name",
		'|| memberDot(tokens, open - 4) || isPunct(tokens[open - 4], "#")) return "";',
		') return "";',
		tests(pick(OWN_HELPERS, "Object-member")),
	],
	[
		"a for await's head opens no function",
		'const looped = isName(tokens[open - 1], "await") && isName(tokens[open - 2], "for");',
		"const looped = false;",
		tests(pick(OWN_PROCESS, "loop-body")),
	],
	[
		"a module's member written where Node copies it to the exports",
		'? ["URL", "fileURLToPath", "promisify"]',
		"? []",
		{
			...tests(pick(REPLACED, "synced", "synced-key", "synced-define", "synced-spy")),
			"p/src/path-synced.mjs": OWN_PATH["p/src/path-synced.mjs"],
		},
	],
	[
		"a helper's member the file replaces",
		"const own = spelled(tokens, owner.value) && !takenNames(tokens).replaced.has(callee);",
		"const own = spelled(tokens, owner.value);",
		tests(pick(HELPER_MEMBERS, "written", "written-key", "spied-member")),
	],
	[
		"at() reads a template's text",
		'const string = only?.type === "string" ? wordAt(tokens, found, first[0]) : null;',
		'const string = only?.type === "string" ? "0" : null;',
		tests({ two: `${CHILD}execFileSync(process.argv.at(\`2\`)!, [placed]);` }),
	],
];

describe("mutations: each rule taken out lets the forms it refuses through", () => {
	it.each(RULES)(
		"%s",
		async (_rule, from, to, files) => {
			const own = allRefused(files).filter((line) => !(line.replace(/: .*$/, "") in RUNNERS));
			expect(await refused(files)).toEqual(own);
			expect(await refused(files, importsCopy(copies, from, to))).toEqual([]);
		},
		60_000,
	);
});
