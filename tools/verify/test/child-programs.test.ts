// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the rows are module text with templates.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
	CHECKS_EXEC,
	CHILDREN,
	checkedRows,
	DOCKER,
	KIT_EXEC,
	PLACED,
	PLACES_ALL,
	scannedRows,
	scannerCopy,
} from "./module-rows.ts";
import type { TempRepo } from "./temp-repo.ts";

// The programs a child may be: node, git and the few others the reader places by their names.
const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

type Rows = Readonly<Record<string, string>>;

// Programs the reader places by one of their names, but not by another.
const BESIDE: Rows = {
	"a shell beside node in a conditional": `${CHILDREN}execFileSync(true ? "sh" : process.execPath, [${PLACED}]);`,
	"an environment's program before node's": `${CHILDREN}execFileSync(process.env.SHELL ?? process.execPath, [${PLACED}]);`,
	"another program beside one it places": `${CHILDREN}export const f = (win: boolean) => execFileSync(win ? "tasklist" : "pgrep", ["x"]);`,
	"a listed program by a path, given nothing": `${CHILDREN}spawnSync("./gen/ps");`,
	"a listed program in a drive's folder, given nothing": `${CHILDREN}spawnSync("C:ps.exe");`,
	"node by a path": `${CHILDREN}execFileSync("/usr/bin/node", [${PLACED}]);`,
	"node by a template's path": `${CHILDREN}execFileSync(\`\${process.cwd()}/node\`, [${PLACED}]);`,
	"a shell beside node through the kit's exec": `${KIT_EXEC}exec(true ? "sh" : process.execPath, [${PLACED}]);`,
};
const DIRECT: Rows = {
	...BESIDE,
	awk: `${CHILDREN}spawnSync("awk", ["-f", "gen/x.awk"]);`,
	lua: `${CHILDREN}execFileSync("lua", ["gen/x.lua"]);`,
	osascript: `${CHILDREN}spawnSync("osascript", ["gen/x.scpt"]);`,
	"docker info": `${CHILDREN}execFileSync("docker", ["info"]);`,
	"cargo build": `${CHILDREN}spawnSync("cargo", ["build", "--locked"]);`,
	"cargo test": `${CHILDREN}execFileSync("cargo", ["test"]);`,
	"cargo test -p": `${CHILDREN}execFileSync("cargo", ["test", "-p", "x"]);`,
	"cargo build -p": `${CHILDREN}execFileSync("cargo", ["build", "-p", "crate"]);`,
	"cargo with a plain env": `${CHILDREN}spawnSync("cargo", ["build"], { env: { ...process.env, CARGO_INCREMENTAL: "0" } });`,
	pyright: `${CHILDREN}spawnSync("pyright", ["."]);`,
	perltidy: `${CHILDREN}spawnSync("perltidy", ["x"]);`,
	rubocop: `${CHILDREN}spawnSync("rubocop", []);`,
	bunyan: `${CHILDREN}spawnSync("bunyan", []);`,
	"a name that starts with a listed one": `${CHILDREN}spawnSync("ps2ascii", ["x"]);`,
	"a program it can't read, given nothing": `${CHILDREN}export function f(tool: string) {\n\treturn spawnSync(tool);\n}`,
	"awk through the kit's exec": `${KIT_EXEC}exec("awk", ["-f", "gen/x.awk"]);`,
};
const LINES: Rows = {
	"awk by its path in a command line": `${CHILDREN}execSync("/usr/bin/awk -f gen/x.awk");`,
	"pyright in a command line": `${CHILDREN}execSync("pyright .");`,
	"a later command's program": `${CHILDREN}execSync("ps -A && pyright .");`,
	"a program after a pipe": `${CHILDREN}execSync("git log | tee gen/x");`,
	"a listed program by a path in a command line": `${CHILDREN}execSync("./gen/ps");`,
};
const RUNNERS: Rows = {
	"cargo through the checks' exec": `${CHECKS_EXEC}exec("cargo", ["fmt", "--check"]);`,
	"docker through the checks' exec": `${CHECKS_EXEC}exec("docker", ["info"]);`,
	"a program by a path through the checks' exec": `${CHECKS_EXEC}exec("./gen/x", ["y"]);`,
	"a listed program by a path through the checks' exec": `${CHECKS_EXEC}exec("./gen/ps", ["y"]);`,
	"another program beside one it places through the checks' exec": `${CHECKS_EXEC}export const f = (win: boolean) => exec(win ? "tasklist" : "pgrep", ["x"]);`,
	"a docker runner's own program": `${DOCKER}runInDocker({ image: "x", cmd: ["node", "--version"] });`,
	"a docker build runner's own program": `${DOCKER}buildImage({ tag: "x", dockerfile: "FROM scratch" });`,
};
const REFUSED = { ...DIRECT, ...LINES, ...RUNNERS };

// The listed programs in the forms they are started in, each beside the name of its program.
const LISTED: Readonly<Record<string, Rows>> = {
	tasklist: {
		"tasklist as CSV": `${CHILDREN}execFileSync("tasklist", ["/FO", "CSV", "/NH"]);`,
		"tasklist through the checks' exec": `${CHECKS_EXEC}exec("tasklist", ["/FO", "CSV"]);`,
	},
	ps: {
		"ps with its columns": `${CHILDREN}execFileSync("ps", ["-A", "-o", "pid=,ppid="]);`,
		"ps through the kit's exec": `${KIT_EXEC}exec("ps", ["-A"]);`,
		"ps in a command line": `${CHILDREN}execSync("git status && ps -A");`,
	},
	lsof: { lsof: `${CHILDREN}execFileSync("lsof", ["-n", "-P", "-w"]);` },
	icacls: {
		"icacls saving an access list": `${CHILDREN}execFileSync("icacls", ["C:/x", "/save", "x.txt"]);`,
	},
	echo: { "echo in a command line": `${CHILDREN}execSync("echo done");` },
	mountvol: { mountvol: `${CHILDREN}execFileSync("mountvol", ["C:/", "/L"]);` },
};
const EXE: Rows = {
	"a listed program past .exe": `${CHILDREN}spawnSync("tasklist.exe", ["/NH"]);`,
};
const CASE: Rows = {
	"a listed program in another case": `${CHILDREN}spawnSync("TaskList", ["/NH"]);`,
};
const PLACED_BY_NAME: Rows = {
	"node by its own path": `${CHILDREN}execFileSync(process.execPath, [${PLACED}]);`,
	"node by its name": `${CHILDREN}execFileSync("node", [${PLACED}]);`,
	git: `${CHILDREN}execFileSync("git", ["status"]);\nexecSync("git log -1");`,
};
const READ: Rows = Object.assign({}, ...Object.values(LISTED), EXE, CASE, PLACED_BY_NAME);

// The text of lib/imports.ts that lists these programs.
const listed = (names: readonly string[]): string => `/^(?:${names.join("|")})(?:\\.exe)?$/i;`;
const NAMES = Object.keys(LISTED);
// Each rule on a child's program, its text in lib/imports.ts and what replaces it in a copy, and the
// rows whose verdict the copy turns around.
const RULES: readonly (readonly [string, string, string, Rows])[] = [
	["any program at all", PLACES_ALL.from, PLACES_ALL.to, REFUSED],
	["a direct call's programs", "if (!programNames.every(placedProgram)) {", "if (false) {", DIRECT],
	[
		"every program a direct call may start",
		"if (!programNames.every(placedProgram)) {",
		"if (!programNames.some(placedProgram)) {",
		BESIDE,
	],
	[
		"a command line's programs",
		'commands.some(([program = ""]) => !placedProgram(program)) ||',
		"",
		LINES,
	],
	[
		"a runner call's program",
		"placedProgram(program) ? kindOf(program) : null;",
		"kindOf(program);",
		RUNNERS,
	],
	...NAMES.map(
		(name) =>
			[
				`${name} as a program it places`,
				listed(NAMES),
				listed(NAMES.filter((other) => other !== name)),
				{ ...LISTED[name], ...(name === "tasklist" ? { ...EXE, ...CASE } : {}) },
			] as const,
	),
	["a listed program past .exe", listed(NAMES), listed(NAMES).replace("(?:\\.exe)?", ""), EXE],
	["a listed program in another case", listed(NAMES), listed(NAMES).replace("$/i;", "$/;"), CASE],
];

const DOCKER_CODE: Rows = {
	"a container's shell given code": `${DOCKER}export function f(code: string) {\n\treturn runInDocker({ image: "x", cmd: ["sh", "-c", code] });\n}`,
	"a container's node given code": `${DOCKER}export function f(code: string) {\n\treturn runInDocker({ image: "x", cmd: ["node", "-e", code] });\n}`,
	"a Dockerfile it can't read": `${DOCKER}export function f(text: string) {\n\treturn buildImage({ tag: "x", dockerfile: text });\n}`,
};
const DOCKER_READ: Rows = {
	"a command in a container's folder": `${DOCKER}export function f(name: string) {\n\treturn runInDocker({ image: "x", cmd: [\`/stage/bin/\${name}\`] });\n}`,
	"a container's literal code": `${DOCKER}runInDocker({ image: "x", cmd: ["node", "-e", "process.exit(0)"] });`,
};

describe("a child's program", () => {
	it("refuses each program it doesn't place, whatever its words, in a call, a command line and a runner's call, and reads the listed ones, node and git", {
		timeout: 120_000,
	}, async () => {
		expect(await checkedRows(repos, { ...REFUSED, ...READ })).toEqual(Object.keys(REFUSED));
	});

	it("still reads a docker runner's command and Dockerfile where every program is placed", () => {
		const rows = { ...DOCKER_CODE, ...DOCKER_READ };
		expect(scannedRows(rows)).toEqual(Object.keys(rows));
		const copy = scannerCopy(copies, PLACES_ALL.from, PLACES_ALL.to);
		expect(scannedRows(rows, copy)).toEqual(Object.keys(DOCKER_CODE));
	});

	it.each(RULES)("mutations: %s", { timeout: 120_000 }, (_rule, from, to, turned) => {
		const all = { ...REFUSED, ...READ };
		const copied = scannedRows(all, scannerCopy(copies, from, to));
		expect(Object.keys(all).filter((row) => copied.includes(row) !== row in REFUSED)).toEqual(
			Object.keys(all).filter((row) => row in turned),
		);
	});
});
