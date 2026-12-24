import { createHook } from "node:async_hooks";
import fs from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";

// Imports modules in order, then calls one function of the last of them, if one is named, and writes
// a report: the files that the imports and the call loaded, and what the code that the call loaded
// did by itself.
const [report = "", called = "", ...modules] = process.argv.splice(2);
const { writeFileSync } = fs;
const files: string[] = [];
const started = new Set<string>();
const opened = new Set<string>();
const variables = new Set<string>();
let imported: number | undefined;
let watching = false;

/** Whether Node itself asks, as its loader does for a module's text: the caller `frame` calls up. */
const byNode = (frame: number): boolean =>
	/\bnode:/.test(new Error().stack?.split("\n")[frame] ?? "");
const variable = (name: string | symbol): void => {
	if (watching && !byNode(4)) variables.add(String(name));
};

registerHooks({
	load(url, context, nextLoad) {
		if (url.startsWith("file:")) files.push(fileURLToPath(url));
		return nextLoad(url, context);
	},
});
// A timer, a socket, a lookup, a child process, a worker or a file handle each has a type here.
createHook({
	init(_id, type) {
		if (watching && type !== "PROMISE" && type !== "TickObject") started.add(type);
	},
}).enable();
process.env = new Proxy(process.env, {
	get(target, name) {
		variable(name);
		return Reflect.get(target, name);
	},
	has(target, name) {
		variable(name);
		return Reflect.has(target, name);
	},
	ownKeys(target) {
		variable("*");
		return Reflect.ownKeys(target);
	},
});
for (const holder of [fs, fs.promises] as unknown as Record<string, unknown>[])
	for (const [name, work] of Object.entries(holder)) {
		if (typeof work !== "function" || /^[A-Z]/.test(name)) continue;
		holder[name] = new Proxy(work, {
			apply(target, self, input: unknown[]) {
				if (watching && !byNode(3)) opened.add(name);
				return Reflect.apply(target, self, input);
			},
		});
	}
syncBuiltinESMExports();

function finish(): void {
	watching = false;
	const text = {
		imported: files.slice(0, imported),
		loaded: files.slice(imported ?? files.length),
		started: [...started],
		opened: [...opened],
		variables: [...variables],
	};
	writeFileSync(report, JSON.stringify(text));
}
// The hub's own entry never returns; it ends the process.
process.on("exit", () => {
	if (imported === undefined) finish();
});

let last: Record<string, unknown> = {};
for (const file of modules) last = (await import(file)) as Record<string, unknown>;
imported = files.length;
watching = true;
if (called !== "") await (last[called] as () => Promise<unknown>)();
for (let turn = 0; turn < 3; turn++) {
	watching = false;
	const next = new Promise((resolve) => setImmediate(resolve));
	watching = true;
	await next;
}
finish();
