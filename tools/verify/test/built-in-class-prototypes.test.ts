import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { allRefused, importsCopy, type Library, moduleRefusals } from "./module-check.ts";
import type { TempRepo } from "./temp-repo.ts";

// The prototype of a class one of Node's built-ins exports, which every socket, stream or emitter
// the process makes of it takes.
const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

const refused = (files: Readonly<Record<string, string>>, library?: Library): Promise<string[]> =>
	moduleRefusals(repos, files, library);

// Each text a test module of its own.
const modules = (texts: Readonly<Record<string, string>>): Record<string, string> =>
	Object.fromEntries(
		Object.entries(texts).map(([name, text]) => [`p/test/${name}.test.ts`, `${text}\n`]),
	);

// A class by each import, and the class it binds.
const NAMED = {
	named: 'import { EventEmitter } from "node:events";\nEventEmitter.prototype.emit = () => true;',
	bare: 'import { EventEmitter } from "events";\nvi.spyOn(EventEmitter.prototype, "emit");',
	renamed: 'import { Socket as S } from "node:net";\nvi.spyOn(S.prototype, "connect");',
	descriptor:
		'import { ClientRequest } from "node:http";\nObject.defineProperty(ClientRequest.prototype, "end", { value: end });',
	keyed: 'import { Dir } from "node:fs";\nReflect.get(Dir, "prototype").readSync = () => null;',
	pattern:
		'import { Writable } from "node:stream";\nconst { prototype } = Writable;\nprototype.write = () => true;',
	awaited:
		'const { Readable } = await import("node:stream");\nReadable.prototype.push = () => true;',
	all: 'const [{ Socket }] = await Promise.all([import("node:net")]);\nvi.spyOn(Socket.prototype, "connect");',
};
const WHOLE = {
	default: 'import stream from "node:stream";\nvi.spyOn(stream.Readable.prototype, "push");',
	assigned: 'import net from "node:net";\nObject.assign(net.Socket.prototype, { connect });',
	namespace:
		'import * as events from "node:events";\nevents.EventEmitter.prototype.emit = () => true;',
	loaded: 'const net = await import("node:net");\nnet.Socket.prototype.connect = connect;',
};

// The class's member by a key the reader can't read, held by a name, and what a keyed call reads.
const READ = "[key];\np.connect = connect;";
const KEYED = {
	named: `import { Socket } from "node:net";\nconst p = Socket${READ}`,
	namespace: `import * as net from "node:net";\nconst p = net.Socket${READ}`,
	default: `import net from "node:net";\nconst p = net.Socket${READ}`,
	awaited: `const { Socket } = await import("node:net");\nconst p = Socket${READ}`,
	loaded: `const net = await import("node:net");\nconst p = net.Socket${READ}`,
	required: `const { Socket: S } = require("node:net");\nconst p = S${READ}`,
	alias: `import { Socket } from "node:net";\nconst S = Socket;\nconst p = S${READ}`,
	pattern: 'import { Socket } from "node:net";\nconst { [key]: p } = Socket;\np.connect = connect;',
	get: 'import { Socket } from "node:net";\nconst p = Reflect.get(Socket, key);\np.connect = connect;',
	descriptors:
		'import { Socket } from "node:net";\nconst all = Object.getOwnPropertyDescriptors(Socket);\nvoid all;',
};

// A member of what the prototype's member holds, written past the parentheses and casts around it.
const THROUGH = {
	cast: 'import { Socket } from "node:net";\n(Socket.prototype.connect as any).apply = connect;',
	grouped: 'import { Socket } from "node:net";\n(Socket.prototype.connect).apply = connect;',
	asserted: 'import net from "node:net";\n(net.Socket.prototype["connect"]! as any).a.b = connect;',
	called:
		'import { Socket } from "node:net";\n((Socket.prototype.address() as any) satisfies any).port = 1;',
	global: "(Object.prototype.toString as any).call = connect;",
};

describe("the prototype of a class one of Node's built-ins exports", () => {
	it("refuses a write of it by a named, renamed or awaited import, and by a whole module's name", async () => {
		const files = modules({
			...NAMED,
			...Object.fromEntries(Object.entries(WHOLE).map(([name, text]) => [`w-${name}`, text])),
		});
		expect(await refused(files)).toEqual(allRefused(files));
		const required = {
			"p/lib/a.cjs": 'const net = require("node:net");\nnet.Socket.prototype.connect = connect;\n',
		};
		expect(await refused(required)).toEqual(allRefused(required));
	});

	it("refuses a key of the class the reader can't read, by each import, an alias, a pattern and a keyed call", async () => {
		const files = modules(KEYED);
		expect(await refused(files)).toEqual(allRefused(files));
	});

	it("refuses a write of what a member of it holds, past parentheses and casts", async () => {
		const files = modules(THROUGH);
		expect(await refused(files)).toEqual(allRefused(files));
	});

	it("refuses an export that hands the class on", async () => {
		const files = modules({
			clause: 'import { Socket } from "node:net";\nexport { Socket };',
			value: 'import net from "node:net";\nexport const S = net.Socket;',
			literal: 'import { Agent } from "node:http";\nexport const kinds = { Agent };',
		});
		expect(await refused(files)).toEqual(allRefused(files));
	});

	it("passes a read of its members, typeof, a comparison, its keys, the class's own uses and a class the file extends from it", async () => {
		const files = modules({
			member:
				'import { Socket } from "node:net";\nexport const connect = Socket.prototype.connect;\nexport const kind = typeof Socket.prototype;',
			through:
				'import { Socket } from "node:net";\nexport const arity = (Socket.prototype.connect as any).length;\nexport const kept = [Socket.prototype.connect as any, (1)];',
			compared:
				'import { Readable } from "node:stream";\nexpect(Object.getPrototypeOf(stream)).toBe(Readable.prototype);',
			keys: 'import { Server } from "node:net";\nexport const names = Object.keys(Server.prototype);',
			used: 'import { type AddressInfo, Server, Socket } from "node:net";\nexport const s: Socket[] = [new Socket()];\nexport const is = (x: unknown): boolean => x instanceof Server;\nexport type A = AddressInfo["port"];',
			extended:
				'import { EventEmitter } from "node:events";\nclass Bus extends EventEmitter {}\nBus.prototype.emit = () => true;',
		});
		expect(await refused(files)).toEqual([]);
	});
});

// Each rule: its text in lib/imports.ts and what replaces it in a copy, and modules the real check
// refuses that the copy passes.
const RULES: readonly (readonly [string, string, string, Readonly<Record<string, string>>])[] = [
	[
		"a class an import names is a Node built-in's, not the file's own",
		"return declared.has(name.value) && !rebound(name.value);",
		'return (\n\t\t\t(declared.has(name.value) || builtinOf(origins.get(name.value)?.source ?? "") !== null) &&\n\t\t\t!rebound(name.value)\n\t\t);',
		NAMED,
	],
	[
		"a class read as a member of a whole module is a Node built-in's, not the file's own",
		"if (memberDot(tokens, end - 1)) return false;\n\t\treturn declared",
		"if (memberDot(tokens, end - 1)) return nodeClass(end);\n\t\treturn declared",
		WHOLE,
	],
	[
		"a class of any of Node's built-ins, not only of those that start code",
		'if (!/^[A-Z]/.test(use.member ?? "")) continue;',
		'if (!LOADING_BUILTINS.has(use.module) || !/^[A-Z]/.test(use.member ?? "")) continue;',
		KEYED,
	],
	[
		"a member's chain goes on past parentheses and casts",
		"const part = unwrapped(tokens, from, k, names);",
		"const part = { start: from, end: k };",
		THROUGH,
	],
];

describe("mutations: each rule taken out lets the rows it refuses through", () => {
	it.each(RULES)(
		"%s",
		async (_rule, from, to, texts) => {
			const files = modules(texts);
			expect(await refused(files)).toEqual(allRefused(files));
			expect(await refused(files, importsCopy(copies, from, to))).toEqual([]);
		},
		60_000,
	);
});
