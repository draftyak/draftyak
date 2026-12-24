import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { reservedWord } from "../../../reserved-tests.ts";
import { listCheckout, listedSet, packageDirs } from "../lib/listing.ts";
import { references } from "../lib/references.ts";
import { Checkout, fold } from "../lib/safe-fs.ts";
import { workspacePackages } from "../reserved-tripwire.ts";
import { gitEnvOf, readerSpy, scrub, type TempRepo, tempRepo } from "./temp-repo.ts";

// Calls of the runners other modules export, judged by the child each starts (RUNNERS), on
// synthetic repositories whose runner modules, at the table's paths, start nothing.
const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

async function refused(files: Readonly<Record<string, string>>): Promise<string[]> {
	const repo = tempRepo();
	repos.push(repo);
	for (const [file, text] of Object.entries(files)) repo.write(file, text);
	repo.commit();
	const { listing } = await listCheckout(repo.dir, { env: gitEnvOf(repo) });
	if (listing === null) throw new Error("no listing");
	const spy = readerSpy(repo.dir, (rel) => reservedWord.test(rel) || path.isAbsolute(rel));
	const checkout = new Checkout(repo.dir, spy.fs);
	const listed = listedSet(listing);
	const isListed = (rel: string): boolean => listed.has(fold(rel));
	const indexed = new Set(listing.entries.map((entry) => fold(entry.path)));
	const paths = [...listing.entries.map((entry) => entry.path), ...listing.untracked].filter(
		(rel) => checkout.kindOf(rel) === "file",
	);
	const text = (rel: string): string | null => {
		const got = isListed(rel) ? checkout.readText(rel) : "unreadable";
		return got === "unreadable" ? null : got;
	};
	const found = references("refs-modules", {
		checkout,
		listed: isListed,
		tracked: (rel) => indexed.has(fold(rel)),
		files: paths,
		text,
		allowedRoots: [],
		packages: workspacePackages(packageDirs(checkout, listing).dirs, text),
	});
	expect(spy.refused).toEqual([]);
	return found.refused.map(({ rel, kind }) => scrub(`${rel}: ${kind}`)).toSorted();
}

// Modules at the tabled runners' paths, with the parameters their rows read.
const RUNNER_MODULES: Readonly<Record<string, string>> = {
	"spikes/kit/repo.ts":
		"export function git(cwd: string, ...args: string[]): string {\n\treturn [cwd, ...args].join(' ');\n}\n",
	"spikes/kit/docker.ts":
		"export function runInDocker(spec: { image: string; cmd: readonly string[] }): string {\n\treturn spec.image;\n}\nexport function buildImage(spec: { tag: string; dockerfile: string }): string {\n\treturn spec.tag;\n}\n",
	"spikes/kit/node.ts": "export function nodeBinary(): string {\n\treturn 'node';\n}\n",
	"spikes/sched-clock/test/nodes.ts":
		"export function run(bin: string, args: readonly string[]): string {\n\treturn [bin, ...args].join(' ');\n}\n",
	"tools/ci-checks/src/lib.ts":
		"export function exec(command: string, args: readonly string[]): string {\n\treturn [command, ...args].join(' ');\n}\nexport function git(args: readonly string[]): string {\n\treturn args.join(' ');\n}\n",
};

const unsupported = (...files: string[]): string[] =>
	files.map((file) => `${file}: unsupported`).toSorted();

describe("calls of the exported runners", () => {
	it("refuses the kit's git given -c with an alias, or a caller's words spread into its argument list, and holds an identity, a list it reads and a folder", async () => {
		const repo = 'import { git } from "../../spikes/kit/repo.ts";\n';
		const spike = 'import { git } from "../../kit/repo.ts";\n';
		const files = {
			...RUNNER_MODULES,
			"p/test/alias.test.ts": `${repo}git(process.cwd(), "-c", "alias.x=!node ./gen/x.cjs", "x");\n`,
			"p/test/words.test.ts": `${repo}export function f(words: string[]) {\n\treturn git(process.cwd(), ...words);\n}\n`,
			"spikes/s99/test/alias.test.ts": `${spike}git(".", "-c", "alias.x=!node ./gen/x.cjs", "x");\n`,
			"spikes/s99/test/words.test.ts": `${spike}export function run(words: string[]) {\n\tgit(".", ...words);\n}\n`,
			"p/test/identity.test.ts": `${repo}git(".", "-c", "user.name=x", "-c", "user.email=x@example.com", "commit", "-m", "x");\n`,
			"p/test/list.test.ts": `${repo}const words = ["status", "--short"];\ngit(".", ...words);\n`,
			"p/test/folder.test.ts": `${repo}export function head(dir: string) {\n\treturn git(dir, "rev-parse", "HEAD");\n}\n`,
		};
		expect(await refused(files)).toEqual(
			unsupported(
				"p/test/alias.test.ts",
				"p/test/words.test.ts",
				"spikes/s99/test/alias.test.ts",
				"spikes/s99/test/words.test.ts",
			),
		);
	});

	it("refuses a docker runner whatever command or Dockerfile it is given", async () => {
		const docker = 'import { buildImage, runInDocker } from "../../spikes/kit/docker.ts";\n';
		const files = {
			...RUNNER_MODULES,
			"p/test/shell.test.ts": `${docker}export function f(code: string) {\n\treturn runInDocker({ image: "x", cmd: ["sh", "-c", code] });\n}\n`,
			"p/test/eval.test.ts": `${docker}export function f(code: string) {\n\treturn runInDocker({ image: "x", cmd: ["node", "-e", code] });\n}\n`,
			"p/test/file.test.ts": `${docker}export function f(text: string) {\n\treturn buildImage({ tag: "x", dockerfile: text });\n}\n`,
			"p/test/stage.test.ts": `${docker}export function f(name: string) {\n\treturn runInDocker({ image: "x", cmd: [\`/stage/bin/\${name}\`] });\n}\n`,
			"p/test/literal.test.ts": `${docker}runInDocker({ image: "x", cmd: ["node", "-e", "process.exit(0)"] });\n`,
		};
		expect(await refused(files)).toEqual(
			unsupported(
				"p/test/eval.test.ts",
				"p/test/file.test.ts",
				"p/test/literal.test.ts",
				"p/test/shell.test.ts",
				"p/test/stage.test.ts",
			),
		);
	});

	it("refuses Node given code to run, and a program its caller gives that no row bounds, and holds Node's own path, a fetched binary and a script", async () => {
		const nodes = 'import { run } from "../../spikes/sched-clock/test/nodes.ts";\n';
		const files = {
			...RUNNER_MODULES,
			"p/test/eval.test.ts": `${nodes}run(process.execPath, ["-e", "process.exit(0)"]);\n`,
			"p/test/code.test.ts": `${nodes}export function f(code: string) {\n\trun(process.execPath, ["--eval", code]);\n}\n`,
			"p/test/program.test.ts": `${nodes}export function f(bin: string) {\n\trun(bin, ["x.mjs"]);\n}\n`,
			"p/test/script.test.ts": `${nodes}run(process.execPath, ["x.mjs", "--flag"]);\n`,
			"p/test/fetched.test.ts": `${nodes}import { nodeBinary } from "../../spikes/kit/node.ts";\nrun(nodeBinary(), ["x.mjs"]);\n`,
		};
		expect(await refused(files)).toEqual(
			unsupported("p/test/code.test.ts", "p/test/eval.test.ts", "p/test/program.test.ts"),
		);
	});

	it("refuses a program that runs code given words, another program's words that would run Node or a shell, and a program its caller gives", async () => {
		const lib = 'import { exec } from "../../tools/ci-checks/src/lib.ts";\n';
		const files = {
			...RUNNER_MODULES,
			"p/test/shell.test.ts": `${lib}exec("powershell.exe", ["-Command", "Get-Date"]);\n`,
			"p/test/words.test.ts": `${lib}exec("tasklist", ["/FI", "node -e 1"]);\n`,
			"p/test/program.test.ts": `${lib}export function f(program: string) {\n\treturn exec(program, []);\n}\n`,
			"p/test/plain.test.ts": `${lib}exec("tasklist", ["/FO", "CSV"]);\n`,
		};
		expect(await refused(files)).toEqual(
			unsupported("p/test/program.test.ts", "p/test/shell.test.ts", "p/test/words.test.ts"),
		);
	});

	it("refuses git, Node or docker given a spread or a list it can't read, docker's words that run a shell, and a runner called through a namespace, and holds a script's own words and another program's list", async () => {
		const lib = 'import { exec, git } from "../../tools/ci-checks/src/lib.ts";\n';
		const nodes = 'import { run } from "../../spikes/sched-clock/test/nodes.ts";\n';
		const repo = 'import { git } from "../../spikes/kit/repo.ts";\n';
		const caller = (call: string): string =>
			`export function f(words: string[]) {\n\treturn ${call};\n}\n`;
		const files = {
			...RUNNER_MODULES,
			"p/test/git-spread.test.ts": `${repo}${caller('git(".", "status", ...words)')}`,
			"p/test/git-list.test.ts": `${lib}${caller("git(words)")}`,
			"p/test/node-spread.test.ts": `${nodes}${caller("run(process.execPath, [...words])")}`,
			"p/test/node-list.test.ts": `${nodes}${caller("run(process.execPath, words)")}`,
			"p/test/docker-spread.test.ts": `${lib}${caller('exec("docker", ["run", ...words])')}`,
			"p/test/docker-list.test.ts": `${lib}${caller('exec("docker", words)')}`,
			"p/test/docker-shell.test.ts": `${lib}${caller('exec("docker", ["run", "x", "sh", "-c", "id"])')}`,
			"p/test/space.test.ts":
				'import * as kit from "../../spikes/kit/repo.ts";\nkit.git(".", "-c", "alias.x=!node ./gen/x.cjs", "x");\n',
			"p/test/script.test.ts": `${nodes}${caller('run(process.execPath, ["x.mjs", ...words])')}`,
			"p/test/other.test.ts": `${lib}${caller('exec("tasklist", words)')}`,
		};
		expect(await refused(files)).toEqual(
			unsupported(
				"p/test/docker-list.test.ts",
				"p/test/docker-shell.test.ts",
				"p/test/docker-spread.test.ts",
				"p/test/git-list.test.ts",
				"p/test/git-spread.test.ts",
				"p/test/node-list.test.ts",
				"p/test/node-spread.test.ts",
				"p/test/space.test.ts",
			),
		);
	});
});
