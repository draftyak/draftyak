// Modules at the tabled runners' paths (RUNNERS) that start nothing, the specifiers a test in
// p/test names them by, and the words it gives their runners.

export const REPO = '"../../spikes/kit/repo.ts"';
export const EXEC = '"../../spikes/kit/exec.ts"';
export const SPAWN = '"../../tools/verify/lib/spawn.ts"';

export const RUNNER_MODULES: Readonly<Record<string, string>> = {
	"spikes/kit/repo.ts":
		"export const git = (cwd: string, ...args: string[]): string => [cwd, ...args].join(' ');\nexport const gitPaths = (): string[] => [];\n",
	"spikes/kit/exec.ts":
		"export const execSync = (program: string, args: string[]): string => [program, ...args].join(' ');\n",
	"tools/verify/lib/spawn.ts":
		"export const capture = (start: { command: string; args: string[] }): string => start.command;\n",
	"p/m/plain.ts": "export const main = (word: string): string => word;\n",
};

// The words each of those modules' runners is given: an alias that has git run a program, and a
// plain command.
export interface Words {
	readonly git: string;
	readonly exec: string;
	readonly capture: string;
}
const wordsOf = (list: string): Words => ({
	git: `process.cwd(), ${list}`,
	exec: `"git", [${list}]`,
	capture: `{ command: "git", args: [${list}] }`,
});
export const ALIAS: Words = wordsOf('"-c", "alias.x=!node ./gen/x.cjs", "x"');
export const STATUS: Words = wordsOf('"status"');

// Modules of p/test, each by its name and written for the words its call is given.
export type Forms = Readonly<Record<string, (words: Words) => string>>;
export const written = (forms: Forms, words: Words): Record<string, string> =>
	Object.fromEntries(
		Object.entries(forms).map(([name, form]) => [`p/test/${name}`, `${form(words)}\n`]),
	);
export const only = (forms: Forms, ...names: string[]): Forms =>
	Object.fromEntries(Object.entries(forms).filter(([name]) => names.includes(name)));
