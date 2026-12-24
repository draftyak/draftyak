import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { inspect } from "node:util";
import { createContext, runInContext } from "node:vm";
import { type MessagePort, Worker } from "node:worker_threads";
import type { HostFetchResult } from "@draftyak/protocol/host-channel";
import { canonicalize } from "@draftyak/protocol/jcs";
import { Ulid } from "@draftyak/protocol/scalars";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type CredentialKindRegistration,
	CredentialRefusal,
	findProfileCredentialKind,
	readCredentialRefusal,
} from "../../hub/src/credentials/registry.ts";
import {
	type AdminOpHandler,
	type AdminOpResult,
	type AiCandidateRequest,
	type AiProfileRegistry,
	type AiRequestBinding,
	type AiRequestBindingWithoutNetwork,
	type CredentialBinding,
	CredentialRefreshError,
	CredentialVault,
	captureEgressPolicy,
	cliConfirmPinScope,
	createAdminOps,
	createPinnedHttpsConnection,
	createProviderHttpBroker,
	type EgressPolicy,
	type HubCompositionContext,
	type HubCompositionRuntime,
	type HubStateAsk,
	type ProviderHttpBroker,
	ProviderHttpError,
	resolveEgressAnswers,
	runCliAdminOp,
	validateEgressAnswers,
	verifyAiRequest,
} from "../../hub/src/index.ts";
import { HUB_NAMESPACES } from "../../hub/src/kernel/namespaces.ts";
import {
	type AiProfileRegistration,
	AiVerificationError,
	aiProfileDestination,
	createAiProfileRegistry,
} from "../../hub/src/plugins/broker/ai/index.ts";
import {
	compatibleSchema,
	messagesSchema,
	responsesSchema,
} from "../../hub/src/plugins/broker/ai/schemas.ts";
import { refuse } from "../../hub/src/plugins/broker/ai/types.ts";
import { builtinRegistrations } from "../../hub/src/plugins/broker/ai/verifiers.ts";
import {
	auditActions,
	bootstrap,
	closeFixture,
	fixture,
	PIN,
} from "../../hub/test/authz/native-fixture.ts";
import { SIWC_ISSUER, SIWC_RESOURCE, SIWC_SCOPES, SiwcAuthError } from "../src/auth-host.ts";
import {
	createSiwcBroker,
	type SiwcAudit,
	type SiwcBroker,
	type SiwcBrokerHub,
	type SiwcCall,
	type SiwcDenial,
	type SiwcPlanBroker,
} from "../src/broker.ts";
import * as compose from "../src/compose.ts";
import {
	composeSiwcCredentials,
	SIWC_DISCONNECT_LINES,
	SIWC_SESSION_CODES,
	type SiwcCredentialDeps,
	type SiwcCredentials,
	type SiwcKindRegistration,
	type SiwcSessionCode,
	type SiwcVaultPort,
} from "../src/credential.ts";
import { checkSiwcDescriptor } from "../src/discovery.ts";
import { SIWC_BUSY_LINE, SIWC_NOT_SIWC_LINE } from "../src/instance-gate.ts";
import { type SiwcAdminOp, siwcNamespace } from "../src/registration.ts";
import { SiwcSignInError } from "../src/sign-in-error.ts";
import {
	createSiwcSignIn,
	SIWC_CONNECT_KIND,
	type SiwcSignIn,
	type SiwcSignInDeps,
} from "../src/signin.ts";
import { SIWC_MODELS_URL, SIWC_PROFILE, SIWC_RESPONSES_URL } from "../src/verifier.ts";
import {
	canary,
	hooksRecorder,
	SIGN_IN_AUTH,
	type SiwcHooksRecorder,
	ulid,
} from "./credential-fixture.ts";
import {
	auditRows,
	CONTEXT_KEYS,
	type ComposeSeam,
	denialRows,
	network,
	openComposedHub,
	openComposeSeam,
	type SeamKindRegistry,
	seamKindRegistry,
	seamRuntime,
	standInLookup,
	VAULT_PORT,
} from "./support/compose-seam.ts";
import { SIWC_AUTH_PATHS } from "./support/siwc-auth-front.ts";

// Records what the composition hands the broker, credential and sign-in modules, and changes nothing.
vi.mock("../src/broker.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/broker.ts")>();
	return { ...actual, createSiwcBroker: vi.fn(actual.createSiwcBroker) };
});
vi.mock("../src/credential.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/credential.ts")>();
	return { ...actual, composeSiwcCredentials: vi.fn(actual.composeSiwcCredentials) };
});
vi.mock("../src/signin.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/signin.ts")>();
	return { ...actual, createSiwcSignIn: vi.fn(actual.createSiwcSignIn) };
});
// Counts the hub vault's credential reads and changes nothing; the provider broker takes the
// method when it loads.
const vaultReads = vi.hoisted(() => ({ count: 0 }));
vi.mock("../../hub/src/credentials/vault.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../hub/src/credentials/vault.ts")>();
	const read = actual.CredentialVault.prototype.withCredential as (...args: unknown[]) => unknown;
	actual.CredentialVault.prototype.withCredential = function (this: unknown, ...args: unknown[]) {
		vaultReads.count++;
		return Reflect.apply(read, this, args);
	} as typeof actual.CredentialVault.prototype.withCredential;
	return { ...actual };
});

const EXPORTS = [
	"SIWC_SIGN_IN_AUTH_KIND",
	"composeSiwc",
	"default",
	"siwcPlanParts",
	"siwcSignInInstances",
];
const OUTSIDE = "request: outside a hub call";
const OTHER_INSTANCE = "request: another instance's call";
const SPENT = "request: the call's one request is spent";
const IN_DESCRIBE = "request: not allowed in ai_describe";
const BEFORE = "request: refused before verification";
const PLAN = "01JC4XQ5V6W7Y8Z9A0B1C2D3E4";
const OTHER = "01JC4XQ5V6W7Y8Z9A0B1C2D3E5";
const REFERENCE = "01JC4XQ5V6W7Y8Z9A0B1C2D3E6";
const RESULT = Object.freeze({ status: 200 }) as unknown as HostFetchResult;
const NETWORK = {
	answers: [{ address: "8.8.8.8", family: 4 as const }],
	policy: { deniedAddresses: [], deniedPorts: [], allowLocal: true },
};
const PACKAGE = path.resolve(import.meta.dirname, "..");
const HUB = path.resolve(import.meta.dirname, "../../hub");
const LOOPBACK = path.join(HUB, "test", "helpers", "loopback-preload.cjs");
// Zod keeps its settings and registry on globalThis.
const ZOD_GLOBALS = ["globalThis.__zod_globalConfig", "globalThis.__zod_globalRegistry"];
const OUTPUT = ["log", "info", "warn", "error", "debug", "trace", "dir", "table"] as const;

// Imports a module in a worker behind the loopback guard. A loaded module's own code hits when it
// calls or reads what the probe traps or flags: fetch, timers, sockets, files, logs, process,
// node:os, child processes and other builtins, the environment, process's listener table and its
// lists, an async resource, the default locale or time zone. An import the module makes that isn't
// relative or node:util/types hits too, and so does, from any file the import loads, a builtin not
// in BUILTINS, a resolve that fails or is never loaded, or a URL that is neither a file nor a
// builtin. Each hit names its kind and first module frame. Every call is also recorded by kind and
// path, with global and Node state compared once the import resolves and once the queues drain.
const PROBE = `
(() => {
const require = globalThis.require;
const { isProxy } = require("node:util/types");
const { parentPort, workerData } = require("node:worker_threads");
for (const dyGlobal of ["module", "exports", "__filename", "__dirname"]) { try { delete globalThis[dyGlobal]; } catch {} }
try { delete globalThis.require; } catch {}
const RA = Reflect.apply;
const RC = Reflect.construct;
const RS = Reflect.set;
const RDP = Reflect.defineProperty;
const RDEL = Reflect.deleteProperty;
const RSPO = Reflect.setPrototypeOf;
const ROK = Reflect.ownKeys;
const RGET = Reflect.get;
const RHAS = Reflect.has;
const RGOPD = Reflect.getOwnPropertyDescriptor;
const ODP = Object.defineProperty;
const OGOPD = Object.getOwnPropertyDescriptor;
const OHO = Object.hasOwn;
const OGPO = Object.getPrototypeOf;
const OENTRIES = Object.entries;
const OFE = Object.fromEntries;
const OIE = Object.isExtensible;
const OKEYS = Object.keys;
const OBJ = Object;
const AISA = Array.isArray;
const NAN = Number.isNaN;
const { port1: reportPort, port2: parentEnd } = new (require("node:worker_threads").MessageChannel)();
parentPort.postMessage({ type: "dytest-channel", port: parentEnd }, [parentEnd]);
const { registerHooks, syncBuiltinESMExports } = require("node:module");
const { createHook } = require("node:async_hooks");
const { fileURLToPath } = require("node:url");
const path = require("node:path");
const fs = require("node:fs");
const net = require("node:net");
const dns = require("node:dns");
let own = false;
const foreign = new Set();
const realLater = setImmediate;
const canonical = Intl.getCanonicalLocales;
const supported = {};
for (const name of ["NumberFormat", "Collator", "PluralRules", "RelativeTimeFormat", "ListFormat", "DisplayNames", "Segmenter", "DurationFormat", "DateTimeFormat"]) {
	const owner = Intl[name];
	const lookup = owner && owner.supportedLocalesOf;
	if (typeof lookup === "function") supported[name] = (locales) => RA(lookup, owner, [locales]);
}
const realSource = Function.prototype.toString;
const realWait = setTimeout;
const later = (...a) => { own = true; try { return realLater(...a); } finally { own = false; } };
const wait = (...a) => { own = true; try { return realWait(...a); } finally { own = false; } };
const real = fs.realpathSync;
const hits = [];
const kinds = new Set();
const types = new Set();
const paths = [];
const loaded = new Set();
// The builtins that files the import loads may resolve.
const BUILTINS = ["node:async_hooks", "node:crypto", "node:http", "node:https", "node:net", "node:url", "node:util/types"];
const loadedUrls = new Set();
const attempts = [];
const builtins = new Set();
const trapped = new WeakSet();
Error.stackTraceLimit = 200;
const RealError = Error;
const framePath = (line) => {
	let text = line.trim();
	if (text.startsWith("at ")) text = text.slice(3);
	const open = text.lastIndexOf("(");
	if (open !== -1 && text.endsWith(")")) text = text.slice(open + 1, -1);
	const b = text.lastIndexOf(":");
	const a = b === -1 ? -1 : text.lastIndexOf(":", b - 1);
	return a === -1 ? "" : text.slice(0, a);
};
const place = (line) => {
	let text = line.trim();
	if (text.startsWith("at ")) text = text.slice(3);
	const open = text.lastIndexOf("(");
	if (open !== -1 && text.endsWith(")")) text = text.slice(open + 1, -1);
	const end = text.lastIndexOf(":");
	return end === -1 ? text : text.slice(0, end);
};
const moduleFrame = () => {
	const limit = RealError.stackTraceLimit;
	const prepare = RealError.prepareStackTrace;
	RealError.stackTraceLimit = 200;
	RealError.prepareStackTrace = undefined;
	try {
		const lines = String(new RealError().stack).split(String.fromCharCode(10));
		const line = lines.find((text) => text.includes("file://") || loaded.has(framePath(text)));
		return line === undefined ? "" : place(line);
	} finally {
		RealError.stackTraceLimit = limit;
		RealError.prepareStackTrace = prepare;
	}
};
const hit = (label) => {
	const where = moduleFrame();
	if (where !== "") hits.push(label + " at " + where);
	return where !== "";
};
const nothing = () => "";
const event = (args) => "(" + String(args[0]) + ")";
const file = (target) => {
	if (typeof target !== "string" && !(target instanceof URL) && !Buffer.isBuffer(target)) return undefined;
	try {
		const text = target instanceof URL ? target.href : String(target);
		const full = text.startsWith("file:") ? fileURLToPath(text) : path.resolve(text);
		try {
			return real(full);
		} catch {
			return full;
		}
	} catch {
		return String(target);
	}
};
let muted = false;
const noted = (label, args, taking) => {
	if (muted) return;
	kinds.add(label);
	const target = taking ? file(args[0]) : undefined;
	if (target !== undefined) paths.push(target);
};
const replaced = [];
const replace = (owner, name, value, label, original) => {
	try {
		const descriptor = OGOPD(owner, name);
		if (descriptor && OHO(descriptor, "value")) owner[name] = value;
		else ODP(owner, name, { value, writable: true, enumerable: true, configurable: true });
	} catch {}
	trapped.add(value);
	if (owner[name] !== value) hits.push("probe: " + label + " isn't trapped");
	replaced.push({ original, value, label });
};
function trap(owner, label, names, kind = nothing, taking = false) {
	for (const name of names) {
		const original = owner[name];
		if (typeof original !== "function") continue;
		replace(owner, name, new Proxy(original, {
			apply(target, self, args) {
				noted(label + "." + name + kind(args), args, taking);
				if (!hit(label + "." + name)) return RA(target, self, args);
				return undefined;
			},
			construct(target, args, next) {
				noted(label + "." + name + kind(args), args, taking);
				if (!hit(label + "." + name)) return RC(target, args, next);
				return {};
			},
		}), label + "." + name, original);
	}
}
const counted = (original, label, taking) => new Proxy(original, {
	apply(target, self, args) {
		noted(label, args, taking);
		return RA(target, self, args);
	},
	construct(target, args, next) {
		noted(label, args, taking);
		return RC(target, args, next);
	},
});
function every(owner, label, taking) {
	for (const name of Object.getOwnPropertyNames(owner)) {
		const original = owner[name];
		if (typeof original !== "function" || trapped.has(original)) continue;
		if (typeof original.native === "function")
			replace(original, "native", counted(original.native, label + "." + name + ".native", taking), label + "." + name + ".native", original.native);
		replace(owner, name, counted(original, label + "." + name, taking), label + "." + name, original);
	}
}
const hook = createHook({
	init(id, type) {
		types.add(type);
		if (!own) foreign.add(type);
		if (type !== "PROMISE") hit("resource." + type);
	},
});
registerHooks({
	resolve(specifier, context, nextResolve) {
		const relative = specifier.startsWith("./") || specifier.startsWith("../");
		if (context.parentURL === workerData && !relative && specifier !== "node:util/types") hits.push("import " + specifier + " at " + workerData);
		const attempt = { specifier, parent: context.parentURL, url: undefined };
		if (loadedUrls.has(context.parentURL)) attempts.push(attempt);
		const result = nextResolve(specifier, context);
		attempt.url = result.url;
		return result;
	},
	load(url, context, nextLoad) {
		loadedUrls.add(url);
		if (url.startsWith("file:")) loaded.add(fileURLToPath(url));
		return nextLoad(url, context);
	},
});
const writes = ["writeFile", "appendFile", "mkdir", "mkdtemp", "rm", "rmdir", "unlink", "rename",
	"copyFile", "cp", "truncate", "symlink", "link"];
const opens = ["open", "readFile", "readdir", "opendir"];
trap(globalThis, "globalThis", ["fetch", "setTimeout", "setInterval", "setImmediate", "WebSocket"]);
trap(AbortSignal, "AbortSignal", ["timeout"]);
trap(console, "console", ["log", "info", "warn", "error", "debug", "trace", "dir", "table"]);
trap(process.stdout, "stdout", ["write"]);
trap(process.stderr, "stderr", ["write"]);
trap(process, "process", ["emitWarning", "_rawDebug"]);
{
	const original = process.cwd;
	replace(process, "cwd", new Proxy(original, {
		apply(target, self, args) {
			noted("process.cwd", args, false);
			hit("process.cwd");
			return RA(target, self, args);
		},
		construct(target, args, next) {
			noted("process.cwd", args, false);
			hit("process.cwd");
			return RC(target, args, next);
		},
	}), "process.cwd", original);
}
trap(process, "process", ["on", "once", "addListener", "prependListener", "prependOnceListener"], event);
{
	const emitter = require("node:events").prototype;
	for (const name of ["on", "once", "addListener", "prependListener", "prependOnceListener"]) {
		const original = emitter[name];
		const listen = process[name];
		replace(emitter, name, new Proxy(original, {
			apply(target, self, args) { return RA(self === process ? listen : target, self, args); },
		}), "EventEmitter.prototype." + name, original);
	}
}
trap(require("node:timers"), "timers", ["setTimeout", "setInterval", "setImmediate"]);
trap(require("node:timers/promises"), "timers/promises", ["setTimeout", "setInterval", "setImmediate"]);
trap(require("node:timers/promises").scheduler, "timers/promises.scheduler", ["wait", "yield"]);
trap(net, "net", ["connect", "createConnection", "createServer"]);
trap(net.Socket.prototype, "net.Socket", ["connect"]);
trap(require("node:tls"), "tls", ["connect", "createServer"]);
trap(require("node:dgram"), "dgram", ["createSocket"]);
trap(dns, "dns", ["lookup", "resolve", "resolve4", "resolve6", "resolveAny"]);
trap(dns.promises, "dns.promises", ["lookup", "resolve", "resolve4", "resolve6", "resolveAny"]);
trap(require("node:http"), "http", ["request", "get", "createServer"]);
trap(require("node:https"), "https", ["request", "get", "createServer"]);
trap(require("node:http2"), "http2", ["connect", "createServer", "createSecureServer"]);
trap(fs, "fs", writes.concat(writes.map((name) => name + "Sync"), ["createWriteStream", "write",
	"writeSync", "writev", "writevSync", "read", "readSync", "readv", "readvSync"]), nothing, true);
trap(fs.promises, "fs.promises", writes, nothing, true);
trap(fs, "fs", opens.concat(opens.map((name) => name + "Sync"), ["createReadStream"]), nothing, true);
trap(fs.promises, "fs.promises", opens, nothing, true);
every(fs, "fs", true);
every(fs.promises, "fs.promises", true);
every(require("node:fs/promises"), "fs/promises", true);
every(require("node:os"), "os", false);

const realEnv = process.env;
// A read of crypto's fips at import shows by its deprecation warning, so warnings stay on here.
{
	const space = new RegExp("[ " + String.fromCharCode(9, 10, 13) + "]+");
	const off = (flag) => { const name = String(flag).replace(/["']/g, "").split("=")[0].replace(/_/g, "-"); return name === "--no-warnings" || name === "--no-deprecation"; };
	if (process.noDeprecation || process.execArgv.some(off) || String(realEnv.NODE_OPTIONS ?? "").split(space).some(off)) hits.push("probe: warnings or deprecation warnings are off");
}
const flagged = (original, label) => new Proxy(original, {
	apply(target, self, args) {
		noted(label, args, false);
		hit(label);
		return RA(target, self, args);
	},
	construct(target, args, next) {
		noted(label, args, false);
		hit(label);
		return RC(target, args, next);
	},
});
function flag(owner, label, names) {
	if (!owner) return;
	for (const name of names ?? Object.getOwnPropertyNames(owner)) {
		let original;
		try { original = owner[name]; } catch { continue; }
		if (typeof original !== "function" || trapped.has(original)) continue;
		replace(owner, name, flagged(original, label + "." + name), label + "." + name, original);
	}
}
const gaps = [];
function watchRead(owner, label, names, allowed = () => false) {
	for (const name of names) {
		const descriptor = Object.getOwnPropertyDescriptor(owner, name);
		if (!descriptor) continue;
		if (!descriptor.configurable) { gaps.push(label + "." + name); continue; }
		let value = descriptor.value;
		Object.defineProperty(owner, name, {
			get() {
				if (!allowed(name)) {
					noted(label + "." + name, [], false);
					hit(label + "." + name);
				}
				return descriptor.get ? RA(descriptor.get, this, []) : value;
			},
			set(v) {
				noted(label + "." + name + "=", [], false);
				hit(label + "." + name + "=");
				if (descriptor.set) RA(descriptor.set, this, [v]);
				else if (descriptor.writable) value = v;
			},
			enumerable: descriptor.enumerable,
			configurable: true,
		});
	}
}
flag(process, "process");
flag(process.hrtime, "process.hrtime", ["bigint"]);
flag(process.memoryUsage, "process.memoryUsage", ["rss"]);
flag(process.report, "process.report");
flag(require("node:child_process"), "child_process");
const inspector = require("node:inspector");
flag(inspector, "inspector");
flag(inspector.Session && inspector.Session.prototype, "inspector.Session");
flag(require("node:v8"), "v8");
try { flag(require("node:sqlite"), "sqlite"); } catch {}
const dc = require("node:diagnostics_channel");
flag(dc, "diagnostics_channel");
flag(dc.Channel && dc.Channel.prototype, "diagnostics_channel.Channel");
flag(require("node:module"), "module", ["registerHooks", "register", "enableCompileCache", "findPackageJSON"]);
flag(require("node:async_hooks"), "async_hooks", ["createHook"]);
flag(require("node:async_hooks").AsyncLocalStorage && require("node:async_hooks").AsyncLocalStorage.prototype, "AsyncLocalStorage", ["enterWith", "disable"]);
flag(Atomics, "Atomics", ["wait", "waitAsync"]);
flag(dns, "dns", ["setDefaultResultOrder", "setServers"]);
flag(dns.promises, "dns.promises", ["setDefaultResultOrder", "setServers"]);
flag(net, "net", ["setDefaultAutoSelectFamily", "setDefaultAutoSelectFamilyAttemptTimeout"]);
flag(require("node:tls"), "tls", ["setDefaultCACertificates"]);
flag(require("node:worker_threads"), "worker_threads", ["setEnvironmentData", "markAsUntransferable", "receiveMessageOnPort"]);
flag(URL, "URL", ["createObjectURL"]);
flag(globalThis.PerformanceObserver && PerformanceObserver.prototype, "PerformanceObserver", ["observe"]);
flag(globalThis.performance && Object.getPrototypeOf(performance), "performance", ["setResourceTimingBufferSize", "clearMarks", "clearMeasures", "clearResourceTimings"]);
watchRead(process, "process", ["argv", "argv0", "execArgv", "execPath", "platform", "arch", "pid", "ppid", "title", "version", "versions", "release", "config", "features", "debugPort", "allowedNodeEnvironmentFlags", "exitCode", "noDeprecation", "throwDeprecation", "traceDeprecation"]);
// Zod's one-time eval-support check reads navigator.userAgent from its own core util.js.
const fromZodUtil = () => { const where = moduleFrame(); const file = where.slice(0, where.lastIndexOf(":")); return file.endsWith("/node_modules/zod/v4/core/util.js") && loadedUrls.has(file); };
try { const proto = Object.getPrototypeOf(globalThis.navigator); watchRead(proto, "navigator", ["hardwareConcurrency", "language", "languages", "platform", "userAgent"], (name) => name === "userAgent" && fromZodUtil()); } catch {}
watchRead(require("node:os"), "os", ["EOL", "devNull", "constants"]);
const ids = new WeakMap();
// A registered symbol can't be a WeakMap key.
const symbolIds = new Map();
let nextId = 0;
const id = (v) => {
	if (typeof v === "symbol") {
		if (!symbolIds.has(v)) symbolIds.set(v, "#" + ++nextId);
		return symbolIds.get(v);
	}
	if (v === 0 && 1 / v < 0) return "number:-0";
	if ((typeof v !== "object" || v === null) && typeof v !== "function") return typeof v + ":" + String(v);
	if (!ids.has(v)) ids.set(v, "#" + ++nextId);
	return ids.get(v);
};
// The agent roots are taken once, so a swapped agent shows in its values entry.
const agents = { http: require("node:http").globalAgent, https: require("node:https").globalAgent };
const watched = () => {
	const events = require("node:events");
	const http = require("node:http");
	const https = require("node:https");
	return {
		globalThis, "Object.prototype": Object.prototype, "Array.prototype": Array.prototype,
		"Function.prototype": Function.prototype, "String.prototype": String.prototype,
		"Number.prototype": Number.prototype, "Promise.prototype": Promise.prototype,
		"RegExp.prototype": RegExp.prototype, "Map.prototype": Map.prototype, "Set.prototype": Set.prototype,
		Error: RealError, "Error.prototype": RealError.prototype, JSON, Math, Reflect, Object, Array, Promise,
		process, EventEmitter: events, "EventEmitter.prototype": events.prototype, tls: require("node:tls"),
		http, https, "http.globalAgent": agents.http, "https.globalAgent": agents.https,
		"http.globalAgent.options": agents.http.options, "https.globalAgent.options": agents.https.options,
		net, dns, os: require("node:os"), console, Buffer, URL, "Intl": Intl, ...globalRoots,
	};
};
const values = {
	"dns.order": () => dns.getDefaultResultOrder(),
	"dns.servers": () => dns.getServers().join(","),
	"net.family": () => net.getDefaultAutoSelectFamily(),
	"net.familyTimeout": () => net.getDefaultAutoSelectFamilyAttemptTimeout(),
	"process.capture": () => process.hasUncaughtExceptionCaptureCallback(),
	"process.maxListeners": () => process.getMaxListeners(),
	"process.umask": () => process.umask(),
	"process.cwd": () => process.cwd(),
	"process.title": () => process.title,
	"process.exitCode": () => process.exitCode,
	"process.sourceMaps": () => process.sourceMapsEnabled,
	"Error.stackTraceLimit": () => RealError.stackTraceLimit,
	"Error.prepareStackTrace": () => id(RealError.prepareStackTrace),
	"globalThis.Error": () => id(globalThis.Error),
	"env.keys": () => OKEYS(realEnv).sort().join(","),
	"env.values": () => { let h = 0; for (const k of OKEYS(realEnv).sort()) { const s = k + "=" + realEnv[k]; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; } return String(h); },
};
for (const key of Reflect.ownKeys(globalThis)) {
	if (key === "localStorage" || key === "sessionStorage") continue;
	try { globalThis[key]; } catch {}
}
function snapshot() {
	muted = true;
	try {
		return snapshotInner();
	} finally {
		muted = false;
	}
}
// Each root's entries are keyed by the key itself, so no two keys share one.
function snapshotInner() {
	const out = new Map();
	for (const [label, owner] of OENTRIES(watched())) {
		if (!owner) continue;
		const entries = new Map();
		for (const key of ROK(owner)) {
			const d = OGOPD(owner, key);
			const flags = (d.writable ? "w" : "-") + (d.enumerable ? "e" : "-") + (d.configurable ? "c" : "-");
			entries.set(key, flags + (OHO(d, "value") ? " v " + id(d.value) : " a " + id(d.get) + " " + id(d.set)));
		}
		entries.set(PROTO, id(OGPO(owner)));
		entries.set(EXTENSIBLE, String(OIE(owner)));
		out.set(label, entries);
	}
	const plain = new Map();
	for (const [name, get] of OENTRIES(values)) {
		try { plain.set(name, String(get())); } catch (e) { plain.set(name, "throws " + String(e && e.code)); }
	}
	out.set(VALUES, plain);
	return out;
}
const PROTO = {};
const EXTENSIBLE = {};
const VALUES = {};
const entryLabel = (root, key) => (root === VALUES ? "value " + String(key)
	: root + (key === PROTO ? " [[Prototype]]" : key === EXTENSIBLE ? " [[Extensible]]" : "." + String(key)));
const changedSince = (before) => {
	const after = snapshot();
	const changed = [];
	for (const [root, entries] of after) {
		const was = before.get(root) || new Map();
		for (const [key, text] of entries) if (was.get(key) !== text) changed.push(entryLabel(root, key));
		for (const key of was.keys()) if (!entries.has(key)) changed.push(entryLabel(root, key) + " (gone)");
	}
	for (const [root, was] of before) if (!after.has(root)) for (const key of was.keys()) changed.push(entryLabel(root, key) + " (gone)");
	return changed.sort();
};
const globalRoots = {};
const isObject = (v) => (typeof v === "object" && v !== null) || typeof v === "function";
for (const key of Reflect.ownKeys(globalThis)) {
	if (key === "localStorage" || key === "sessionStorage") continue;
	const d = Object.getOwnPropertyDescriptor(globalThis, key);
	let v = Object.hasOwn(d, "value") ? d.value : undefined;
	if (d.get) {
		try { v = d.get.call(globalThis); } catch {}
		let again;
		try { again = globalThis[key]; } catch {}
		if (v !== again) hits.push("probe: global " + String(key) + " isn't stable");
		if (isObject(v)) globalRoots["global " + String(key) + " [[Prototype]]"] = Object.getPrototypeOf(v);
	}
	if (key === "process" || key === "console") continue;
	if (isObject(v) && v !== globalThis) globalRoots["global " + String(key)] = v;
	if (typeof v === "function" && v.prototype && typeof v.prototype === "object") globalRoots["global " + String(key) + ".prototype"] = v.prototype;
}
for (const [label, space] of [["Intl", Intl], ["WebAssembly", globalThis.WebAssembly], ["Temporal", globalThis.Temporal]]) {
	if (!space) continue;
	for (const key of Reflect.ownKeys(space)) {
		const d = Object.getOwnPropertyDescriptor(space, key);
		const v = Object.hasOwn(d, "value") ? d.value : undefined;
		if ((typeof v !== "object" || v === null) && typeof v !== "function") continue;
		globalRoots[label + "." + String(key)] = v;
		if (typeof v === "function" && v.prototype && typeof v.prototype === "object") globalRoots[label + "." + String(key) + ".prototype"] = v.prototype;
	}
}
{
	const of = Object.getPrototypeOf;
	const tag = (x) => x[Symbol.toStringTag];
	const typed = of(Uint8Array);
	const generator = of(function* () {}).constructor;
	const asyncFunction = of(async () => {}).constructor;
	const asyncGenerator = of(async function* () {}).constructor;
	const segments = new Intl.Segmenter("en").segment("");
	for (const [label, v, same] of [
		["TypedArray", typed, (x) => x === of(Float64Array) && x.prototype === of(Int8Array.prototype)],
		["TypedArray.prototype", typed.prototype, (x) => x === of(BigUint64Array.prototype)],
		["%ArrayIteratorPrototype%", of([].values()), (x) => x === of(new Uint8Array(0).keys()) && tag(x) === "Array Iterator"],
		["%MapIteratorPrototype%", of(new Map().entries()), (x) => x === of(new Map().keys()) && tag(x) === "Map Iterator"],
		["%SetIteratorPrototype%", of(new Set().values()), (x) => x === of(new Set().entries()) && tag(x) === "Set Iterator"],
		["%StringIteratorPrototype%", of(""[Symbol.iterator]()), (x) => tag(x) === "String Iterator"],
		["%RegExpStringIteratorPrototype%", of("".matchAll(/x/g)), (x) => x === of(/y/g[Symbol.matchAll]("")) && tag(x) === "RegExp String Iterator"],
		["%IteratorHelperPrototype%", of([].values().map(Boolean)), (x) => x === of([].values().drop(0)) && tag(x) === "Iterator Helper"],
		["%WrapForValidIteratorPrototype%", of(Iterator.from({ next: () => ({ done: true }) })), (x) => of(x) === Iterator.prototype && Object.hasOwn(x, "next") && Object.hasOwn(x, "return")],
		["%GeneratorFunction%", generator, (x) => x.name === "GeneratorFunction" && of(x) === Function],
		["%GeneratorFunction.prototype%", generator.prototype, (x) => x === of(function* () {}) && tag(x) === "GeneratorFunction"],
		["%AsyncFunction%", asyncFunction, (x) => x.name === "AsyncFunction" && of(x) === Function],
		["%AsyncFunction.prototype%", asyncFunction.prototype, (x) => x === of(async function () {}) && tag(x) === "AsyncFunction"],
		["%AsyncGeneratorFunction%", asyncGenerator, (x) => x.name === "AsyncGeneratorFunction" && of(x) === Function],
		["%AsyncGeneratorFunction.prototype%", asyncGenerator.prototype, (x) => x === of(async function* () {}) && tag(x) === "AsyncGeneratorFunction"],
		["%GeneratorPrototype%", generator.prototype.prototype, (x) => x === of(of((function* () {})())) && tag(x) === "Generator"],
		["%AsyncGeneratorPrototype%", asyncGenerator.prototype.prototype, (x) => x === of(of((async function* () {})())) && tag(x) === "AsyncGenerator"],
		["%AsyncIteratorPrototype%", of(asyncGenerator.prototype.prototype), (x) => Object.hasOwn(x, Symbol.asyncIterator) && of(x) === Object.prototype],
		["%SegmentsPrototype%", of(segments), (x) => x === of(new Intl.Segmenter("en").segment("a")) && Object.hasOwn(x, "containing")],
		["%SegmentIteratorPrototype%", of(segments[Symbol.iterator]()), (x) => tag(x) === "Segmenter String Iterator"],
	]) {
		if (!isObject(v) || !same(v)) hits.push("probe: " + label + " isn't found");
		globalRoots[label] = v;
	}
}
values["process.report"] = () => ["directory", "filename", "compact", "signal", "reportOnFatalError", "reportOnSignal", "reportOnUncaughtException", "excludeNetwork", "excludeEnv"].map((k) => String(process.report[k])).join("|");
watchRead(process.report, "process.report", ["directory", "filename", "compact", "signal", "reportOnFatalError", "reportOnSignal", "reportOnUncaughtException", "excludeNetwork", "excludeEnv"]);
values["performance.entries"] = () => performance.getEntries().length;
// These accessors keep their values in closures or fields; their lazy getters settle here first.
for (const read of [() => process._exiting, () => process.finalization, () => console._stdout, () => console._stderr]) { try { read(); } catch {} }
values["process.exiting"] = () => String(process._exiting);
values["process.finalization"] = () => id(process.finalization);
values["console.stdout"] = () => id(console._stdout);
values["console.stderr"] = () => id(console._stderr);
values["http.globalAgent"] = () => id(require("node:http").globalAgent);
values["https.globalAgent"] = () => id(require("node:https").globalAgent);
// node:stream's and node:events' lasting defaults, which listed exports inherit through their [[Prototype]] chains.
{
	const stream = OGPO(require("node:http").OutgoingMessage);
	const events = require("node:events");
	const mark = isObject(stream) ? OGOPD(stream, "getDefaultHighWaterMark") : undefined;
	const getMark = mark && OHO(mark, "value") ? mark.value : undefined;
	const capture = OGOPD(events, "captureRejections");
	const getCapture = capture && capture.get;
	if (typeof getMark !== "function" || typeof getCapture !== "function") hits.push("probe: a stream or events default isn't found");
	values["stream.highWaterMark"] = () => RA(getMark, stream, [false]);
	values["stream.objectHighWaterMark"] = () => RA(getMark, stream, [true]);
	values["events.captureRejections"] = () => RA(getCapture, events, []);
}
values["globalThis getters"] = () => ROK(globalThis).filter((k) => k !== "localStorage" && k !== "sessionStorage" && OGOPD(globalThis, k).get).map((k) => String(k) + "=" + id(RA(OGOPD(globalThis, k).get, globalThis, []))).join(",");
const looked = (key) => {
	kinds.add("env." + String(key));
	hit("env." + String(key));
};
const env = new Proxy(process.env, {
	get(target, key) { looked(key); return RGET(target, key); },
	has(target, key) { looked(key); return RHAS(target, key); },
	ownKeys(target) { looked("*"); return ROK(target); },
	getOwnPropertyDescriptor(target, key) { looked(key); return RGOPD(target, key); },
	set(target, key, value) { looked(key); return RS(target, key, value); },
	deleteProperty(target, key) { looked(key); return RDEL(target, key); },
	defineProperty(target, key, descriptor) { looked(key); return RDP(target, key, descriptor); },
});
ODP(process, "env", { value: env, writable: true, enumerable: true, configurable: true });
if (process.env !== env) hits.push("probe: the environment isn't trapped");
replaced.push({ original: realEnv, value: env, label: "process.env" });
// Any write to process._events, to a list in it or to the property itself hits.
let slotNow;
{
	const raw = process._events;
	const wrote = (label) => { noted(label, [], false); hit(label); };
	const emitting = (() => {
		const probe = new (require("node:events"))();
		const f = () => {};
		probe.on("x", f);
		probe.on("x", f);
		return Object.getOwnPropertySymbols(probe._events.x).find((s) => s.description === "events.emitting");
	})();
	if (typeof emitting !== "symbol") hits.push("probe: the emitting counter isn't found");
	const list = (items, label) => {
		const proxy = new Proxy(items, {
			set(target, key, value, receiver) {
				if (receiver !== proxy) return RS(target, key, value, receiver);
				if (key !== emitting || typeof value !== "number") wrote(label + " list");
				return RS(target, key, value);
			},
			defineProperty(target, key, descriptor) { wrote(label + " list"); return RDP(target, key, descriptor); },
			deleteProperty(target, key) { wrote(label + " list"); return RDEL(target, key); },
			setPrototypeOf(target, proto) { wrote(label + " list"); return RSPO(target, proto); },
		});
		return proxy;
	};
	const watch = (table) => {
		for (const key of ROK(table)) if (AISA(table[key])) table[key] = list(table[key], "process._events." + String(key));
		const proxy = new Proxy(table, {
			set(target, key, value, receiver) {
				if (receiver !== proxy) return RS(target, key, value, receiver);
				const label = "process._events." + String(key);
				wrote(label + "=");
				return RS(target, key, AISA(value) ? list(value, label) : value);
			},
			defineProperty(target, key, descriptor) { wrote("process._events." + String(key) + " defined"); return RDP(target, key, descriptor); },
			deleteProperty(target, key) { wrote("process._events." + String(key) + " deleted"); return RDEL(target, key); },
			setPrototypeOf(target, proto) { wrote("process._events [[Prototype]]"); return RSPO(target, proto); },
		});
		return proxy;
	};
	let events = watch(raw);
	ODP(process, "_events", {
		get() { return events; },
		set(value) {
			"use strict";
			if (!isObject(this)) return;
			// Another receiver that isn't a Proxy takes only ordinary [[Set]]'s receiver step.
			if (this !== process && !isProxy(this)) {
				const d = OGOPD(this, "_events");
				if (d === undefined) ODP(this, "_events", { value, writable: true, enumerable: true, configurable: true });
				else if (OHO(d, "value") && d.writable) RDP(this, "_events", { value });
				return;
			}
			if (this !== process) {
				try { ODP(this, "_events", { value, writable: true, enumerable: true, configurable: true }); const d = OGOPD(process, "_events"); if (!d || d.set !== slotNow.set) wrote("process._events= through another receiver"); return; } catch (error) { if (!OIE(this)) throw error; }
			}
			wrote("process._events=");
			events = isObject(value) ? watch(value) : value;
		},
		enumerable: true,
		configurable: true,
	});
	slotNow = OGOPD(process, "_events");
	if (process._events !== events) hits.push("probe: process._events isn't trapped");
	replaced.push({ original: raw, value: events, label: "process._events" });
}
{
	const onProcess = (value) => value === process || isProxy(value);
	const toKey = (key) => new Proxy({}, { get: (t, k) => k })[key];
	const slotHit = (label) => { noted(label + " process._events", [], false); hit(label + " process._events"); };
	const slotOf = () => { const d = OGOPD(process, "_events"); return d ? [d.get, d.set, d.value, OHO(d, "value")] : []; };
	const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
	const wrap = (owner, name, apply) => {
		const original = owner[name];
		replace(owner, name, new Proxy(original, { apply(target, self, args) { const before = slotOf(); try { return apply(target, self, args); } finally { if (!same(before, slotOf())) slotHit(name + " changed"); } } }), "slot " + name, original);
	};
	const define = (label) => (target, self, args) => {
		if (!isObject(args[0])) return RA(target, self, args);
		const key = toKey(args[1]);
		if (onProcess(args[0]) && key === "_events") slotHit(label);
		return RA(target, self, [args[0], key, ...args.slice(2)]);
	};
	wrap(Object, "defineProperty", define("Object.defineProperty"));
	wrap(Reflect, "defineProperty", define("Reflect.defineProperty"));
	wrap(Reflect, "deleteProperty", define("Reflect.deleteProperty"));
	wrap(Object, "defineProperties", (target, self, args) => { if (onProcess(args[0])) slotHit("Object.defineProperties"); return RA(target, self, args); });
	wrap(Reflect, "set", (target, self, args) => {
		if (!isObject(args[0])) return RA(target, self, args);
		const key = toKey(args[1]);
		const receiver = args.length > 3 ? args[3] : args[0];
		if (onProcess(receiver) && key === "_events") slotHit("Reflect.set");
		return RA(target, self, [args[0], key, ...args.slice(2)]);
	});
	for (const name of ["__defineGetter__", "__defineSetter__"]) wrap(Object.prototype, name, (target, self, args) => {
		if (self === null || self === undefined || typeof args[1] !== "function") return RA(target, self, args);
		const key = toKey(args[0]);
		if (onProcess(self) && key === "_events") slotHit(name);
		return RA(target, self, [key, ...args.slice(1)]);
	});
}
syncBuiltinESMExports();
const running = [];
const graph = () => {
	for (const { specifier, parent, url } of attempts) {
		if (url === undefined) {
			hits.push("resolve " + specifier + " failed at " + parent);
			continue;
		}
		if (!loadedUrls.has(url)) hits.push("unloaded " + url + " at " + parent);
		if (url.startsWith("node:")) {
			builtins.add(url);
			if (!BUILTINS.includes(url)) hits.push("builtin " + url + " at " + parent);
		} else if (!url.startsWith("file:")) hits.push("import " + url + " at " + parent);
	}
};
// Zod's config may hold only the defaults the loaded zod installs itself.
const zod = async () => {
	const config = globalThis.__zod_globalConfig;
	if (config === undefined) return;
	try {
		const urls = [...loadedUrls];
		const locales = [];
		const memos = [];
		for (const url of urls.filter((u) => u.endsWith("/zod/v4/locales/en.js"))) locales.push(RA(realSource, (await import(url)).default().localeError, []));
		for (const url of urls.filter((u) => u.endsWith("/zod/v4/core/memoizer.js"))) memos.push((await import(url)).memoizer());
		for (const key of ROK(config)) {
			const d = OGOPD(config, key);
			const v = OHO(d, "value") ? d.value : undefined;
			const own = OHO(d, "value") && (key === "localeError" ? typeof v === "function" && locales.includes(RA(realSource, v, [])) : key === "memoizer" && memos.includes(v));
			if (!own) hits.push("zod config " + String(key));
		}
	} catch (error) {
		hits.push("probe: zod's config isn't read: " + String(error));
	}
};
const report = (keys) => { muted = true; graph(); reportPort.on("message", () => {}); return reportPort.postMessage({
	keys,
	hits,
	kinds: [...kinds].sort(),
	types: [...types].sort(),
	foreign: [...foreign].sort(),
	paths: paths.filter((target) => !loaded.has(target)).sort(),
	running,
	changed: changedSince(before),
	gaps,
	builtins: [...builtins].sort(),
	listed: BUILTINS,
	listeners: (() => { try { return OFE(process.eventNames().map((name) => [String(name), process.listenerCount(name)])); } catch (error) { return { unreadable: String(error && error.message) }; } })(),
}); };
const flaggedIf = (original, label, when) => new Proxy(original, {
	apply(target, self, args) {
		if (when(args)) {
			noted(label, args, false);
			hit(label);
		}
		return RA(target, self, args);
	},
	construct(target, args, next) {
		if (when(args)) {
			noted(label, args, false);
			hit(label);
		}
		return RC(target, args, next);
	},
});
function flagIf(owner, label, names, when) {
	if (!owner) return;
	for (const name of names) {
		let original;
		try { original = owner[name]; } catch { continue; }
		if (typeof original !== "function" || trapped.has(original)) continue;
		replace(owner, name, flaggedIf(original, label + "." + name, when), label + "." + name, original);
	}
}
const always = () => true;
const noArgument = (args) => args[0] === undefined;
const toStr = (x) => \`\${x}\`;
const canon = (value) => canonical(value);
const unsupported = (list, by) => list.length === 0 || (by !== undefined && by(list).length === 0);
const realNumberValueOf = Number.prototype.valueOf;
const realBigIntValueOf = BigInt.prototype.valueOf;
const realGetTime = Date.prototype.getTime;
const canCall = (getter, self) => { try { RA(getter, self, []); return true; } catch { return false; } };
const isDate = (self) => canCall(realGetTime, self);
const validDate = (self) => { try { return !NAN(RA(realGetTime, self, [])); } catch { return false; } };
const notNullish = (self) => self !== null && self !== undefined;
// A zone reader reads options through this view, so the probe takes the timeZone the reader reads.
const zoneView = (options, seen) => {
	if (options === undefined || options === null) return options;
	const original = isObject(options) ? options : OBJ(options);
	return new Proxy({}, {
		get(target, key) { const value = RGET(original, key, original); if (key === "timeZone") seen.zone = value; return value; },
	});
};
// A locale or zone reader reads its deciding argument once, at the engine's step, and the real reader gets that value.
const localeMethod = (owner, label, names, brand, by, localeArg, strings, zone) => {
	if (!owner) return;
	for (const name of names) {
		const original = owner[name];
		if (typeof original !== "function" || trapped.has(original)) continue;
		replace(owner, name, new Proxy(original, {
			apply(target, receiver, args) {
				if (!brand(receiver)) return RA(target, receiver, args);
				let self = receiver;
				const rest = args.slice();
				if (strings === 1) self = toStr(receiver);
				else if (strings === 2) { self = toStr(receiver); rest[0] = toStr(args[0]); }
				if (localeArg >= 0) {
					const list = canon(rest[localeArg]);
					if (unsupported(list, by)) { noted(label + "." + name, args, false); hit(label + "." + name); }
					rest[localeArg] = list;
				} else if (!zone) {
					noted(label + "." + name, args, false);
					hit(label + "." + name);
				}
				if (zone) {
					const seen = { zone: undefined };
					rest[1] = zoneView(rest[1], seen);
					try { return RA(target, self, rest); } finally { if (seen.zone === undefined) { noted(label + "." + name + " zone", args, false); hit(label + "." + name + " zone"); } }
				}
				return RA(target, self, rest);
			},
		}), label + "." + name, original);
	}
};
const intlCtor = (name, by, zone) => {
	const original = Intl[name];
	if (typeof original !== "function" || trapped.has(original)) return;
	const readable = name === "NumberFormat" || name === "Collator" || name === "DateTimeFormat";
	let proxy;
	const build = (self, args, newTarget, asNew) => {
		let target = newTarget;
		if (asNew && newTarget !== undefined && newTarget !== proxy) {
			const proto = newTarget.prototype;
			target = function () {};
			target.prototype = proto;
		}
		const list = canon(args[0]);
		if (unsupported(list, by)) { noted("Intl." + name, args, false); hit("Intl." + name); }
		const rest = [list, ...args.slice(1)];
		if (zone) {
			const seen = { zone: undefined };
			rest[1] = zoneView(rest[1], seen);
			try { return asNew ? RC(original, rest, target) : RA(original, self, rest); } finally { if (seen.zone === undefined) { noted("Intl." + name + " zone", args, false); hit("Intl." + name + " zone"); } }
		}
		return asNew ? RC(original, rest, target) : RA(original, self, rest);
	};
	proxy = new Proxy(original, {
		apply(target, self, args) { return readable ? build(self, args, undefined, false) : RA(original, self, args); },
		construct(target, args, newTarget) { return build(undefined, args, newTarget, true); },
	});
	replace(Intl, name, proxy, "Intl." + name, original);
};
for (const name of ["NumberFormat", "Collator", "PluralRules", "RelativeTimeFormat", "ListFormat", "DisplayNames", "Segmenter", "DurationFormat"])
	intlCtor(name, supported[name], false);
intlCtor("DateTimeFormat", supported.DateTimeFormat, true);
localeMethod(Date.prototype, "Date", ["getTimezoneOffset", "toString", "toDateString", "toTimeString", "getFullYear", "getMonth", "getDate", "getDay", "getHours", "getMinutes", "getYear", "getSeconds", "getMilliseconds", "setSeconds", "setMilliseconds", "setMonth", "setDate", "setHours", "setMinutes"], validDate, undefined, -1, 0, false);
localeMethod(Date.prototype, "Date", ["setYear", "setFullYear"], isDate, undefined, -1, 0, false);
localeMethod(Date.prototype, "Date", ["toLocaleString", "toLocaleDateString", "toLocaleTimeString"], validDate, supported.DateTimeFormat, 0, 0, true);
localeMethod(String.prototype, "String", ["toLocaleLowerCase", "toLocaleUpperCase"], notNullish, undefined, 0, 1, false);
localeMethod(String.prototype, "String", ["localeCompare"], notNullish, supported.Collator, 1, 2, false);
localeMethod(Number.prototype, "Number", ["toLocaleString"], (self) => canCall(realNumberValueOf, self), supported.NumberFormat, 0, 0, false);
localeMethod(BigInt.prototype, "BigInt", ["toLocaleString"], (self) => canCall(realBigIntValueOf, self), supported.NumberFormat, 0, 0, false);
if (globalThis.Temporal) {
	flagIf(Temporal.Now, "Temporal.Now", ["timeZoneId"], always);
	flagIf(Temporal.Now, "Temporal.Now", ["plainDateTimeISO", "plainDateISO", "plainTimeISO", "zonedDateTimeISO"], noArgument);
	const brandOf = (type, key) => { const proto = Temporal[type] && Temporal[type].prototype; const descriptor = proto && OGOPD(proto, key); const getter = descriptor && descriptor.get; return (self) => (getter ? canCall(getter, self) : false); };
	for (const [type, key, zone] of [["PlainDate", "calendarId", true], ["PlainTime", "hour", true], ["PlainDateTime", "calendarId", true], ["PlainYearMonth", "calendarId", true], ["PlainMonthDay", "calendarId", true], ["ZonedDateTime", "epochNanoseconds", false]])
		localeMethod(Temporal[type] && Temporal[type].prototype, "Temporal." + type, ["toLocaleString"], brandOf(type, key), supported.DateTimeFormat, 0, 0, zone);
	localeMethod(Temporal.Duration && Temporal.Duration.prototype, "Temporal.Duration", ["toLocaleString"], brandOf("Duration", "sign"), supported.DurationFormat, 0, 0, false);
	localeMethod(Temporal.Instant && Temporal.Instant.prototype, "Temporal.Instant", ["toLocaleString"], brandOf("Instant", "epochNanoseconds"), supported.DateTimeFormat, 0, 0, true);
}
const realParse = Date.parse;
const realTime = Date.prototype.getTime;
const localText = (value) => {
	if (typeof value !== "string" || (NAN(realParse(value)) && !/275760|271821/.test(value))) return false;
	let end = 0;
	while (end < value.length && value.charCodeAt(end) !== 0) end++;
	const read = value.slice(0, end);
	return !(/^(?!-000000)([0-9]{4}|[+-][0-9]{6})(-(0[1-9]|1[0-2])(-(0[1-9]|[12][0-9]|3[01]))?)?(T(([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9]([.][0-9]+)?)?|24:00(:00([.]0+)?)?)(Z|[+-]([01][0-9]|2[0-3]):?[0-5][0-9]))?$/.test(read)
		|| /^((Sun|Mon|Tue|Wed|Thu|Fri|Sat), )?[0-9]{1,2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [0-9]{4,6} [0-9]{2}:[0-9]{2}(:[0-9]{2})? (GMT|UTC|UT|[+-][0-9]{4})$/.test(read)
		|| /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [0-9]{2} [0-9]{4,6} [0-9]{2}:[0-9]{2}:[0-9]{2} GMT[+-][0-9]{4}( [(][^()]*[)])?$/.test(read));
};
const dated = (value) => {
	try {
		RA(realTime, value, []);
		return true;
	} catch {
		return false;
	}
};
const primitive = (value) => {
	const exotic = value[Symbol.toPrimitive];
	if (exotic !== undefined && exotic !== null) {
		const result = RA(exotic, value, ["default"]);
		if (!isObject(result)) return result;
	} else {
		for (const name of ["valueOf", "toString"]) {
			const method = value[name];
			if (typeof method !== "function") continue;
			const result = RA(method, value, []);
			if (!isObject(result)) return result;
		}
	}
	throw new TypeError("Cannot convert object to primitive value");
};
replace(Date, "parse", new Proxy(realParse, {
	apply(target, self, args) {
		const text = typeof args[0] === "symbol" ? args[0] : String(args[0]);
		if (localText(text)) {
			noted("Date.parse", args, false);
			hit("Date.parse");
		}
		return RA(target, self, [text]);
	},
}), "Date.parse", realParse);
replace(globalThis, "Date", new Proxy(Date, {
	apply(target, self, args) {
		noted("Date()", args, false);
		hit("Date()");
		return RA(target, self, args);
	},
	construct(target, args, next) {
		const value = args.length === 1 && isObject(args[0]) && !dated(args[0]) ? [primitive(args[0])] : args;
		if (value.length > 1 || localText(value[0])) {
			noted("new Date", args, false);
			hit("new Date");
		}
		return RC(target, value, next);
	},
}), "Date", Date);
// Every function a listed builtin exports hits when a loaded module calls it, and so does a root's
// own data property that holds one. registration.ts may compute its migrations folder.
{
	const REGISTRATION = new URL("./registration.ts", workerData).href;
	const MIGRATIONS = new URL("./migrations/", REGISTRATION).href;
	const hrefOf = OGOPD(URL.prototype, "href").get;
	const fromRegistration = () => { const where = moduleFrame(); return where.slice(0, where.lastIndexOf(":")) === REGISTRATION; };
	const allowed = {
		"node:url URL": (args) => args.length === 2 && args[0] === "./migrations/" && args[1] === REGISTRATION && fromRegistration(),
		"node:url fileURLToPath": (args) => args.length === 1 && canCall(hrefOf, args[0]) && RA(hrefOf, args[0], []) === MIGRATIONS && fromRegistration(),
	};
	// Only these exports can't be replaced, each as found: isKeyObject, isCryptoKey and crypto's
	// getRandomValues, which stay unflagged, and three accessors that hold no function, left unread.
	const FIXED = [
		"node:crypto fips accessor function function ---",
		"node:crypto webcrypto accessor function undefined -e-",
		"node:crypto subtle accessor function undefined -e-",
		"node:crypto getRandomValues accessor function undefined -e-",
		"node:util/types isKeyObject data function -e-",
		"node:util/types isCryptoKey data function -e-",
	];
	const shape = (d) => (OHO(d, "value") ? "data " + typeof d.value : "accessor " + typeof d.get + " " + typeof d.set) + " " + (d.writable ? "w" : "-") + (d.enumerable ? "e" : "-") + (d.configurable ? "c" : "-");
	const fixed = [];
	const wrappers = new Map();
	for (const { original, value } of replaced) if (!wrappers.has(original)) wrappers.set(original, value);
	const listed = new Map();
	const labels = new Map();
	for (const name of BUILTINS) {
		const exports = require(name);
		for (const key of ROK(exports)) {
			const d = OGOPD(exports, key);
			if (OHO(d, "value") ? !d.writable && !d.configurable : !d.configurable) {
				if (!OHO(d, "value") || typeof d.value === "function") fixed.push(name + " " + String(key) + " " + shape(d));
				continue;
			}
			let original;
			try { original = OHO(d, "value") ? d.value : RA(d.get, exports, []); } catch { hits.push("probe: " + name + " " + String(key) + " isn't read"); continue; }
			if (typeof original !== "function" || trapped.has(original)) continue;
			const label = name.slice(5) + "." + String(key);
			const when = allowed[name + " " + String(key)];
			if (!wrappers.has(original)) wrappers.set(original, when ? flaggedIf(original, label, (args) => !when(args)) : flagged(original, label));
			if (!labels.has(original)) labels.set(original, label);
			listed.set(original, wrappers.get(original));
			// An accessor becomes a data property that keeps its enumerable flag.
			if (!OHO(d, "value")) { try { ODP(exports, key, { value: wrappers.get(original), writable: true, enumerable: d.enumerable, configurable: true }); } catch {} }
			replace(exports, key, wrappers.get(original), label, original);
		}
	}
	for (const entry of fixed) if (!FIXED.includes(entry)) hits.push("probe: " + entry + " can't be replaced");
	for (const entry of FIXED) if (!fixed.includes(entry)) hits.push("probe: " + entry + " isn't found");
	// A listed function's prototype whose constructor is another function holds a shim's real class,
	// which is flagged under the export's label.
	for (const [original, label] of [...labels]) {
		const p = OGOPD(original, "prototype");
		const proto = p && OHO(p, "value") ? p.value : undefined;
		if (!isObject(proto)) continue;
		const c = OGOPD(proto, "constructor");
		const real = c && OHO(c, "value") ? c.value : undefined;
		if (typeof real !== "function" || real === original || listed.has(real) || trapped.has(real)) continue;
		listed.set(real, flagged(real, label));
		replace(proto, "constructor", listed.get(real), label + ".prototype.constructor", real);
	}
	for (const [root, owner] of OENTRIES(watched())) {
		if (!isObject(owner)) continue;
		for (const key of ROK(owner)) {
			const d = OGOPD(owner, key);
			if (d && OHO(d, "value") && listed.has(d.value)) replace(owner, key, listed.get(d.value), root + "." + String(key), d.value);
		}
	}
	// A link on the [[Prototype]] chain of a listed function, or of a getter or setter a listed builtin
	// holds, to a listed original points at its wrapper.
	const starts = [...listed.keys()];
	for (const name of BUILTINS) {
		const exports = require(name);
		for (const key of ROK(exports)) {
			const d = OGOPD(exports, key);
			if (!OHO(d, "value")) for (const part of [d.get, d.set]) if (typeof part === "function") starts.push(part);
		}
	}
	for (const start of starts) {
		for (let at = start, up = OGPO(at), n = 0; isObject(up) && n < 64; at = up, up = OGPO(at), n++) {
			if (!listed.has(up)) continue;
			if (!RSPO(at, listed.get(up))) hits.push("probe: a listed original's [[Prototype]] isn't trapped");
			break;
		}
	}
}
// A replaced constructor's prototype points back at its wrapper.
for (const { original, value, label } of [...replaced]) {
	if (typeof original !== "function") continue;
	const shape = Object.getOwnPropertyDescriptor(original, "prototype");
	const proto = shape && Object.hasOwn(shape, "value") ? shape.value : undefined;
	if (!isObject(proto)) continue;
	const back = Object.getOwnPropertyDescriptor(proto, "constructor");
	if (back && Object.hasOwn(back, "value") && back.value === original) replace(proto, "constructor", value, label + ".prototype.constructor", original);
}
// No original the probe replaced stays in a data property of a root or of a replaced prototype.
{
	muted = true;
	try {
		const originals = new Map();
		for (const { original, label } of replaced) if (isObject(original) && !originals.has(original)) originals.set(original, label);
		const holders = Object.entries(watched());
		for (const name of BUILTINS) holders.push([name, require(name)]);
		for (const [original, label] of originals) {
			const shape = typeof original === "function" ? Object.getOwnPropertyDescriptor(original, "prototype") : undefined;
			if (shape && Object.hasOwn(shape, "value") && isObject(shape.value)) holders.push([label + ".prototype", shape.value]);
		}
		for (const [label, owner] of holders) {
			if (!isObject(owner)) continue;
			for (const key of Reflect.ownKeys(owner)) {
				const d = Object.getOwnPropertyDescriptor(owner, key);
				if (d && Object.hasOwn(d, "value") && originals.has(d.value)) hits.push("probe: " + label + "." + String(key) + " holds the original " + originals.get(d.value));
			}
		}
		// Nor on the chains of a function a listed builtin holds, getters and setters included: up its
		// [[Prototype]] chain, up its prototype's chain and at each prototype's constructor, every function
		// met, other than the start itself, is a wrapper or a known base: a function no listed builtin exports,
		// found by its measured link.
		const dataOf = (owner, key) => { const d = isObject(owner) ? OGOPD(owner, key) : undefined; return d && OHO(d, "value") ? d.value : undefined; };
		const stream = OGPO(require("node:http").OutgoingMessage);
		const events = require("node:events");
		const crypto = require("node:crypto");
		const readable = dataOf(stream, "Readable");
		const writable = dataOf(stream, "Writable");
		const duplex = dataOf(stream, "Duplex");
		const transform = dataOf(stream, "Transform");
		const lazy = OGPO(crypto.Cipheriv);
		const keyBase = OGPO(crypto.KeyObject);
		const tlsServer = require("node:tls").Server;
		const KNOWN = [
			["node:stream", stream, OGPO(stream) === events],
			["node:stream Readable", readable, OGPO(readable) === stream],
			["node:stream Writable", writable, OGPO(writable) === stream],
			["node:stream Duplex", duplex, OGPO(duplex) === readable],
			["node:stream Transform", transform, OGPO(transform) === duplex],
			["LazyTransform", lazy, OGPO(lazy) === transform],
			["node:events", events, OGPO(events) === Function.prototype],
			["EventTarget", dataOf(globalThis, "EventTarget"), OGPO(dataOf(globalThis, "EventTarget")) === Function.prototype],
			["Event", dataOf(globalThis, "Event"), OGPO(dataOf(globalThis, "Event")) === Function.prototype],
			["KeyObject's native base", keyBase, OGPO(keyBase) === Function.prototype],
			["node:tls Server", tlsServer, OGPO(tlsServer) === require("node:net").Server],
		];
		const known = new Map();
		for (const [label, base, linked] of KNOWN) {
			if (typeof base !== "function" || !linked || trapped.has(base) || originals.has(base)) hits.push("probe: the known base " + label + " isn't as measured");
			else known.set(base, label);
		}
		const met = (fn, from, start) => {
			if (typeof fn === "function" && fn !== start && !trapped.has(fn) && !known.has(fn)) hits.push("probe: the walk from " + from + " meets " + String(dataOf(fn, "name") || "a function") + ", no wrapper or known base");
		};
		const metConstructor = (owner, from, start) => {
			const d = isObject(owner) ? OGOPD(owner, "constructor") : undefined;
			if (d && !OHO(d, "value")) hits.push("probe: the walk from " + from + " meets a constructor accessor");
			else if (d) met(d.value, from, start);
		};
		for (const name of BUILTINS) {
			const exports = require(name);
			for (const key of ROK(exports)) {
				const d = OGOPD(exports, key);
				const from = name + " " + String(key);
				for (const start of OHO(d, "value") ? [d.value] : [d.get, d.set]) {
					if (typeof start !== "function") continue;
					for (let up = OGPO(start), n = 0; isObject(up) && up !== Function.prototype && n < 64; up = OGPO(up), n++) {
						met(up, from, start);
						metConstructor(dataOf(up, "prototype"), from, start);
					}
					for (let at = dataOf(start, "prototype"), n = 0; isObject(at) && at !== Object.prototype && n < 64; at = OGPO(at), n++) metConstructor(at, from, start);
				}
			}
		}
	} finally {
		muted = false;
	}
}
let before;
muted = true;
Promise.all(["node:process", "node:os", "node:worker_threads"].map((name) => import(name))).then(() => {
	syncBuiltinESMExports();
	muted = false;
	before = snapshot();
	hook.enable();
	return import(workerData);
}).then(
	(namespace) => {
		{ muted = true; try { running.push(process.getActiveResourcesInfo().sort()); } finally { muted = false; } }
		later(() => wait(() => later(() => {
			hook.disable();
			{ muted = true; try { running.push(process.getActiveResourcesInfo().sort()); } finally { muted = false; } }
			muted = true;
			zod().then(() => report(OKEYS(namespace).sort()));
		}), 200));
	},
	(error) => {
		hook.disable();
		hits.push("import failed: " + String(error));
		report([]);
	},
);
})();
`;

interface ImportRecord {
	readonly keys: readonly string[];
	readonly hits: readonly string[];
	readonly kinds: readonly string[];
	readonly types: readonly string[];
	readonly foreign: readonly string[];
	readonly paths: readonly string[];
	readonly running: readonly (readonly string[])[];
	readonly changed: readonly string[];
	readonly gaps: readonly string[];
	readonly builtins: readonly string[];
	readonly listed: readonly string[];
	readonly listeners: Readonly<Record<string, number>>;
	readonly stdout: string;
	readonly stderr: string;
}

// The record comes with the probe thread's stdout and stderr, read until both streams end. An import
// that sends no report within deadlineMs of its start fails then, without waiting for its thread to
// stop: terminate() waits for a native call to return.
async function freshImport(file: string, deadlineMs: number): Promise<ImportRecord> {
	const url = pathToFileURL(file).href;
	const thread = new Worker(PROBE, {
		eval: true,
		execArgv: ["--require", LOOPBACK],
		workerData: url,
		stdout: true,
		stderr: true,
	});
	const output = { stdout: "", stderr: "" };
	const ended = Promise.all(
		(["stdout", "stderr"] as const).map((name) => {
			const stream = thread[name];
			stream.setEncoding("utf8");
			stream.on("data", (chunk: string) => {
				output[name] += chunk;
			});
			return new Promise((resolve, reject) => {
				stream.once("end", resolve);
				stream.once("error", reject);
			});
		}),
	);
	const state: { channel?: MessagePort; late?: unknown } = {};
	let record: Omit<ImportRecord, "stdout" | "stderr">;
	try {
		record = await new Promise((resolve, reject) => {
			let settled = false;
			const deadline = setTimeout(
				() => fail(new Error("the import probe sent no report in time")),
				deadlineMs,
			);
			// After the report, a failure is kept and thrown once the streams have ended.
			function fail(error: unknown): void {
				if (settled) state.late ??= error;
				else {
					settled = true;
					clearTimeout(deadline);
					reject(error);
				}
			}
			thread.on("message", (message: { type?: string; port?: MessagePort }) => {
				if (!state.channel && message && message.type === "dytest-channel" && message.port) {
					state.channel = message.port;
					state.channel.on("message", (value) => {
						if (settled) fail(new Error("the import probe sent a second report"));
						else if (thread.stdout.readableEnded || thread.stderr.readableEnded)
							fail(new Error("the import probe's output ended before its report"));
						else {
							settled = true;
							clearTimeout(deadline);
							resolve(value);
						}
					});
					return;
				}
				fail(new Error("the import probe sent an unexpected message"));
			});
			thread.once("error", (error) => {
				if (!settled) fail(error);
			});
			thread.once("exit", (code) => {
				if (!settled) fail(new Error(`the import probe exited with ${code}`));
			});
		});
	} catch (error) {
		state.channel?.close();
		ended.catch(() => undefined);
		thread.terminate().catch(() => undefined);
		throw error;
	}
	await thread.terminate();
	await ended;
	state.channel?.close();
	if (state.late !== undefined) throw state.late;
	return { ...record, ...output };
}

function beyond(have: readonly string[], base: readonly string[]): string[] {
	const left = [...base];
	return have.filter((item) => {
		const index = left.indexOf(item);
		if (index !== -1) left.splice(index, 1);
		return index === -1;
	});
}

function hub(change: Partial<SiwcBrokerHub> = {}): SiwcBrokerHub {
	return Object.freeze({
		createAiProfileRegistry,
		builtinRegistrations,
		refuse,
		AiVerificationError,
		ProviderHttpError,
		responsesSchema,
		...change,
	});
}

function nativeBinding(): AiRequestBindingWithoutNetwork {
	return {
		draft: {
			model: "dytest-plan-model",
			system: "dytest system",
			prompt: "dytest prompt",
			contextIds: ["c1"],
		},
		settings: { kind: "responses" },
		endpoint: SIWC_RESPONSES_URL,
	};
}

interface PlanRequest {
	readonly candidate: AiCandidateRequest;
	readonly binding: AiRequestBinding;
}

function planRequest(): PlanRequest {
	return {
		candidate: {
			method: "POST",
			url: SIWC_RESPONSES_URL,
			headers: [["content-type", "application/json"]],
			body: new TextEncoder().encode("{}"),
		},
		binding: { ...nativeBinding(), ...NETWORK },
	};
}

function siwcBinding(owner: string): CredentialBinding {
	return { ownerKind: "provider", ownerId: owner, kind: "siwc" } as unknown as CredentialBinding;
}

const unused = (): never => {
	throw new Error("dytest: not used here");
};

function recordingBroker(
	sent: unknown[][],
	streamed: unknown[][],
	started: unknown[][] = [],
): ProviderHttpBroker {
	return Object.freeze({
		execute: async (...args: unknown[]) => {
			sent.push(args);
			return RESULT;
		},
		stream: (...args: unknown[]) => {
			streamed.push(args);
			return Object.freeze({
				response: Promise.resolve(RESULT),
				completion: Promise.resolve(),
				start: () => {
					started.push(args);
				},
				cancel: () => undefined,
			});
		},
		close: () => undefined,
	}) as unknown as ProviderHttpBroker;
}

function verifyingBroker(registry: AiProfileRegistry, verdicts: unknown[]): ProviderHttpBroker {
	return Object.freeze({
		execute: async (profile: unknown, candidate: unknown, binding: unknown) => {
			try {
				verifyAiRequest(registry, profile, candidate as AiCandidateRequest, {
					...(binding as AiRequestBindingWithoutNetwork),
					...NETWORK,
				});
			} catch (error) {
				verdicts.push(error);
				throw error;
			}
			verdicts.push("verified");
			return RESULT;
		},
		stream: unused,
		close: () => undefined,
	}) as unknown as ProviderHttpBroker;
}

async function refused(work: Promise<unknown>): Promise<void> {
	await expect(work).rejects.toBeInstanceOf(ProviderHttpError);
}

let output: (() => unknown[][])[] = [];

// Each case that calls this must log and print nothing at all.
function listen(): void {
	const spies = [
		...OUTPUT.map((name) => vi.spyOn(console, name).mockImplementation(() => undefined)),
		vi.spyOn(process.stdout, "write").mockImplementation(() => true),
		vi.spyOn(process.stderr, "write").mockImplementation(() => true),
		vi.spyOn(process, "emitWarning").mockImplementation(() => undefined),
		vi
			.spyOn(process as unknown as { _rawDebug(...args: unknown[]): void }, "_rawDebug")
			.mockImplementation(() => undefined),
	];
	output = spies.map((spy) => () => {
		const calls: unknown[][] = spy.mock.calls;
		spy.mockRestore();
		return calls;
	});
}

beforeEach(() => {
	vi.mocked(createSiwcBroker).mockClear();
	vi.mocked(composeSiwcCredentials).mockClear();
	vi.mocked(createSiwcSignIn).mockClear();
});

afterEach(async () => {
	await new Promise((resolve) => setImmediate(resolve));
	await new Promise((resolve) => setTimeout(resolve, 0));
	const written = output.flatMap((collect) => collect());
	output = [];
	expect(written).toEqual([]);
});

describe("the instance filter and the plan parts", () => {
	it("exports the kind, the filter and the plan parts, with no effect on import", async ({
		task,
	}) => {
		expect(Object.keys(compose).sort()).toEqual(EXPORTS);
		expect(compose.SIWC_SIGN_IN_AUTH_KIND).toBe("oauth2-dynamic-agent");
		// Each import gets a third of the case's timeout, so one that never settles fails first. With the
		// timeout off, or a third past setTimeout's range, it gets 10 s.
		const timeout = task.timeout;
		const deadline =
			Number.isFinite(timeout) && timeout > 0 && timeout / 3 <= 2_147_483_647
				? timeout / 3
				: 10_000;
		const folder = mkdtempSync(path.join(tmpdir(), "dytest-compose-"));
		try {
			writeFileSync(path.join(folder, "package.json"), '{ "type": "module" }\n');
			writeFileSync(path.join(folder, "empty.ts"), "export {};\n");
			const empty = await freshImport(path.join(folder, "empty.ts"), deadline);
			const imported = await freshImport(path.join(PACKAGE, "src", "compose.ts"), deadline);
			expect(empty).toMatchObject({
				keys: [],
				hits: [],
				paths: [],
				changed: [],
				foreign: ["PROMISE"],
				builtins: [],
			});
			expect(empty.running).toHaveLength(2);
			expect(empty.types).toEqual(expect.arrayContaining(["Immediate", "Timeout"]));
			expect({
				keys: imported.keys,
				hits: imported.hits,
				kinds: beyond(imported.kinds, empty.kinds),
				types: beyond(imported.types, empty.types),
				foreign: beyond(imported.foreign, empty.foreign),
				paths: imported.paths,
				running: imported.running.map((now, index) => beyond(now, empty.running[index] ?? [])),
				changed: beyond(imported.changed, empty.changed).filter(
					(key) => !ZOD_GLOBALS.includes(key),
				),
				gaps: imported.gaps,
				builtins: imported.builtins,
				listeners: imported.listeners,
				stdout: imported.stdout,
				stderr: imported.stderr,
			}).toEqual({
				keys: EXPORTS,
				hits: [],
				kinds: [],
				types: [],
				foreign: [],
				paths: [],
				running: [[], []],
				changed: [],
				gaps: empty.gaps,
				builtins: imported.listed,
				listeners: empty.listeners,
				stdout: empty.stdout,
				stderr: empty.stderr,
			});
		} finally {
			rmSync(folder, { recursive: true, force: true });
		}
	});

	it("describes only plain sign-in entries, each as a fresh frozen copy", () => {
		listen();
		const kind = compose.SIWC_SIGN_IN_AUTH_KIND;
		let trapped = 0;
		const count = <T>(value: T): T => {
			trapped++;
			return value;
		};
		const traps: ProxyHandler<object> = {
			get: (target, key) => count(Reflect.get(target, key)),
			has: (target, key) => count(Reflect.has(target, key)),
			ownKeys: (target) => count(Reflect.ownKeys(target)),
			getOwnPropertyDescriptor: (target, key) =>
				count(Reflect.getOwnPropertyDescriptor(target, key)),
			getPrototypeOf: (target) => count(Reflect.getPrototypeOf(target)),
		};
		const signIn = { name: "dytest plan", auth: { kind, issuer: "https://issuer.example" } };
		const bare = Object.assign(Object.create(null) as object, {
			name: "dytest null prototype",
			auth: Object.assign(Object.create(null) as object, { kind }),
		});
		const spacedAuth = Object.defineProperty({ kind }, "secret", {
			enumerable: true,
			get: () => count("dytest secret"),
		});
		const spaced = { name: "  dytest spaced plan  ", auth: spacedAuth };
		const frozen = Object.freeze({
			name: "dytest frozen",
			auth: Object.freeze({ kind }),
			configuration: Object.freeze({ endpoint: "https://issuer.example" }),
		});
		const tagged = {
			name: "dytest tagged",
			auth: Object.defineProperty({ kind }, Symbol.toStringTag, { get: () => count(undefined) }),
		};
		const accepted = new Map<string, { readonly name: string; readonly auth: object }>([
			["mixed-case", { name: "Dytest Mixed Case", auth: { kind } }],
			["unnamed", { name: "", auth: { kind } }],
			["long-name", { name: "dytest long ".padEnd(300, "n"), auth: { kind } }],
			["decomposed", { name: "dytest e\u0301", auth: { kind } }],
			["tabbed", { name: "dytest\ttab", auth: { kind } }],
			["frozen", frozen],
			["tagged", tagged],
		]);
		const realm = createContext({ kind });
		const callable = (prototype: object | null, members: object): object => {
			const value: object = Object.setPrototypeOf(() => undefined, prototype);
			for (const [key, member] of Object.entries(members))
				Object.defineProperty(value, key, {
					value: member,
					enumerable: true,
					writable: true,
					configurable: true,
				});
			return value;
		};
		const table = new Map<string, unknown>([
			["sign-in", signIn],
			["null-prototype", bare],
			[PLAN, spaced],
			...accepted,
			["realm-entry", runInContext("({ name: 'dytest realm', auth: { kind } })", realm)],
			["realm-auth", { name: "dytest realm auth", auth: runInContext("({ kind })", realm) }],
			[
				"auth-derived",
				{
					name: "dytest derived",
					auth: Object.assign(Object.create(Object.create(null)), { kind }),
				},
			],
			["api-key", { name: "dytest key", auth: { kind: "api-key" } }],
			["auth-null", { name: "dytest null", auth: null }],
			["auth-string", { name: "dytest string", auth: kind }],
			["auth-array", { name: "dytest array", auth: Object.assign([], { kind }) }],
			["auth-prototype", { name: "dytest", auth: Object.assign(Object.create({}), { kind }) }],
			["no-kind", { name: "dytest no kind", auth: { issuer: "https://issuer.example" } }],
			["entry-kind", { name: "dytest entry kind", kind, auth: { kind: "api-key" } }],
			["entry-kind-only", { name: "dytest entry kind only", kind, auth: {} }],
			["other-case", { name: "dytest case", auth: { kind: "OAuth2-Dynamic-Agent" } }],
			["kind-array", { name: "dytest kind array", auth: { kind: [kind] } }],
			["kind-space-after", { name: "dytest space after", auth: { kind: `${kind} ` } }],
			["kind-space-before", { name: "dytest space before", auth: { kind: ` ${kind}` } }],
			[
				"kind-getter",
				{
					name: "dytest getter",
					auth: Object.defineProperty({}, "kind", { enumerable: true, get: () => count(kind) }),
				},
			],
			["kind-inherited", { name: "dytest inherited", auth: Object.create({ kind }) }],
			["kind-proxy", { name: "dytest proxy", auth: new Proxy({ kind }, traps) }],
			["entry-proxy", new Proxy({ name: "dytest proxy", auth: { kind } }, traps)],
			["entry-inherited", Object.assign(Object.create({}), { name: "dytest", auth: { kind } })],
			["name-number", { name: 7, auth: { kind } }],
			[
				"name-getter",
				Object.defineProperty({ auth: { kind } }, "name", {
					enumerable: true,
					get: () => count("dytest getter"),
				}),
			],
			[
				"auth-getter",
				Object.defineProperty({ name: "dytest auth getter" }, "auth", {
					enumerable: true,
					get: () => count({ kind }),
				}),
			],
			["entry-array", Object.assign([], { name: "dytest array entry", auth: { kind } })],
			["entry-list", [{ name: "dytest list", auth: { kind } }]],
			["entry-function", callable(Object.prototype, { name: "dytest function", auth: { kind } })],
			["entry-function-null", callable(null, { name: "dytest null function", auth: { kind } })],
			[
				"auth-function",
				{ name: "dytest function auth", auth: callable(Object.prototype, { kind }) },
			],
			["name-object", { name: new String("dytest name object"), auth: { kind } }],
			["kind-object", { name: "dytest kind object", auth: { kind: new String(kind) } }],
			["kind-text", { name: "dytest kind text", auth: { kind: { toString: () => count(kind) } } }],
		]);
		const asked: string[] = [];
		const instances = compose.siwcSignInInstances((instance) => {
			asked.push(instance);
			return table.get(instance);
		});
		expect(Object.isFrozen(instances)).toBe(true);
		expect(Reflect.ownKeys(instances)).toEqual(["describe"]);
		const first = instances.describe("sign-in");
		expect(first).toEqual({ name: "dytest plan", auth: signIn.auth });
		expect(first?.auth).toBe(signIn.auth);
		expect(first).not.toBe(signIn);
		expect(Object.isFrozen(first)).toBe(true);
		expect(first && Reflect.ownKeys(first)).toEqual(["name", "auth"]);
		const second = instances.describe("sign-in");
		expect(second).toEqual(first);
		expect(second).not.toBe(first);
		const answered = instances.describe("null-prototype");
		expect(answered).toEqual({ name: "dytest null prototype", auth: bare.auth });
		expect(answered?.auth).toBe(bare.auth);
		expect(answered).not.toBe(bare);
		expect(Object.isFrozen(answered)).toBe(true);
		expect(answered && Reflect.ownKeys(answered)).toEqual(["name", "auth"]);
		const upper = instances.describe(PLAN);
		expect({
			keys: upper && Reflect.ownKeys(upper),
			frozen: Object.isFrozen(upper),
			name: upper?.name,
			auth: upper?.auth === spacedAuth,
		}).toStrictEqual({
			keys: ["name", "auth"],
			frozen: true,
			name: "  dytest spaced plan  ",
			auth: true,
		});
		const described = [...accepted].map(([key, entry]) => {
			const info = instances.describe(key);
			return {
				keys: info && Reflect.ownKeys(info),
				frozen: Object.isFrozen(info),
				fresh: info !== entry,
				name: info?.name,
				auth: info?.auth === entry.auth,
			};
		});
		expect(described).toStrictEqual(
			[...accepted.values()].map(({ name }) => ({
				keys: ["name", "auth"],
				frozen: true,
				fresh: true,
				name,
				auth: true,
			})),
		);
		const answers = ["sign-in", "null-prototype", PLAN, ...accepted.keys()];
		const others = [...table.keys()].filter((key) => !answers.includes(key));
		const unknown = ["unknown", " sign-in "];
		for (const key of [...others, ...unknown]) expect(instances.describe(key), key).toBeUndefined();
		expect(asked).toEqual([
			"sign-in",
			"sign-in",
			"null-prototype",
			...answers.slice(2),
			...others,
			...unknown,
		]);
		expect(trapped).toBe(0);
		let thrown = 0;
		const failing = compose.siwcSignInInstances(() => {
			thrown++;
			throw new Error("dytest lookup");
		});
		expect(failing.describe("sign-in")).toBeUndefined();
		expect(thrown).toBe(1);
		const throws: unknown[] = [
			"dytest",
			null,
			runInContext("new Error('dytest')", createContext({})),
			new TypeError("dytest"),
			new RangeError("dytest"),
		];
		const caught = throws.map((value) => {
			let calls = 0;
			const throwing = compose.siwcSignInInstances(() => {
				calls++;
				throw value;
			});
			let answer: unknown;
			try {
				answer = throwing.describe("sign-in");
			} catch (error) {
				answer = error;
			}
			return { answer, calls };
		});
		expect(caught).toStrictEqual(throws.map(() => ({ answer: undefined, calls: 1 })));
		const unreadable = (key: string): object => {
			const sandbox = new Proxy(
				{},
				{
					getOwnPropertyDescriptor: (target, name) => {
						if (name === key) throw new Error("dytest unreadable");
						return Reflect.getOwnPropertyDescriptor(target, name);
					},
				},
			);
			const context: object = runInContext("globalThis", createContext(sandbox));
			Object.setPrototypeOf(context, Object.prototype);
			return context;
		};
		for (const entry of [
			unreadable("name"),
			{ name: "dytest unreadable", auth: unreadable("kind") },
		]) {
			let calls = 0;
			const reading = compose.siwcSignInInstances(() => {
				calls++;
				return entry;
			});
			let answer: unknown;
			try {
				answer = reading.describe("sign-in");
			} catch (error) {
				answer = error;
			}
			expect(answer).toBeUndefined();
			expect(calls).toBe(1);
		}
		let later = 0;
		const fullerAuth = { kind };
		const fullerEntry = Object.defineProperty(
			{
				name: "dytest fuller",
				auth: fullerAuth,
				configuration: { endpoint: "https://issuer.example" },
			},
			"later",
			{
				enumerable: true,
				get: () => {
					later++;
					return "dytest later";
				},
			},
		);
		const fuller = compose.siwcSignInInstances(() => fullerEntry).describe("sign-in");
		expect({
			keys: fuller && Reflect.ownKeys(fuller),
			frozen: Object.isFrozen(fuller),
			name: fuller?.name,
			auth: fuller?.auth,
			later,
		}).toStrictEqual({
			keys: ["name", "auth"],
			frozen: true,
			name: "dytest fuller",
			auth: fullerAuth,
			later: 0,
		});
		const flakyAsked: string[] = [];
		let broken = false;
		const flaky = compose.siwcSignInInstances((instance) => {
			flakyAsked.push(instance);
			if (broken) throw new Error("dytest lookup down");
			return table.get(instance);
		});
		const working = [flaky.describe("sign-in")?.name, flaky.describe("null-prototype")?.name];
		broken = true;
		expect({
			working,
			broken: [flaky.describe("sign-in"), flaky.describe("null-prototype")],
			asked: flakyAsked,
		}).toStrictEqual({
			working: ["dytest plan", "dytest null prototype"],
			broken: [undefined, undefined],
			asked: ["sign-in", "null-prototype", "sign-in", "null-prototype"],
		});
		const inherited = new Map<string, unknown>([
			["name-inherited", { auth: { kind } }],
			["auth-inherited", { name: "dytest auth inherited" }],
			["kind-inherited", { name: "dytest kind inherited", auth: {} }],
			[
				"kind-accessor",
				{
					name: "dytest kind accessor",
					auth: Object.defineProperty({}, "kind", { enumerable: true, get: () => count(kind) }),
				},
			],
			[
				"kind-setter",
				{
					name: "dytest kind setter",
					auth: Object.defineProperty({}, "kind", { enumerable: true, set: () => undefined }),
				},
			],
		]);
		const fromPrototype = compose.siwcSignInInstances((instance) => inherited.get(instance));
		const planted = { name: "dytest planted", auth: { kind }, kind, value: kind, writable: true };
		let found: unknown[] = [];
		for (const [key, value] of Object.entries(planted))
			Object.defineProperty(Object.prototype, key, { value, configurable: true, writable: true });
		try {
			found = [...inherited.keys()].map((key) => fromPrototype.describe(key));
		} finally {
			for (const key of Object.keys(planted)) Reflect.deleteProperty(Object.prototype, key);
		}
		expect({ found, trapped }).toStrictEqual({
			found: [...inherited.keys()].map(() => undefined),
			trapped: 0,
		});
		expect(Object.isExtensible(signIn) && Object.isExtensible(signIn.auth)).toBe(true);
		expect(Reflect.ownKeys(signIn)).toEqual(["name", "auth"]);
		expect(Reflect.ownKeys(signIn.auth)).toEqual(["kind", "issuer"]);
		const askedFirst: string[] = [];
		const askedSecond: string[] = [];
		const firstFilter = compose.siwcSignInInstances((instance) => {
			askedFirst.push(instance);
			return { name: "dytest first", auth: { kind } };
		});
		const secondFilter = compose.siwcSignInInstances((instance) => {
			askedSecond.push(instance);
			return undefined;
		});
		expect({
			answers: [firstFilter.describe("one")?.name, secondFilter.describe("two")],
			askedFirst,
			askedSecond,
		}).toStrictEqual({
			answers: ["dytest first", undefined],
			askedFirst: ["one"],
			askedSecond: ["two"],
		});
		const askedAgain: string[] = [];
		let known = false;
		const growing = compose.siwcSignInInstances((instance) => {
			askedAgain.push(instance);
			return known ? { name: "dytest added", auth: { kind } } : undefined;
		});
		const missing = growing.describe(PLAN);
		known = true;
		expect({ missing, added: growing.describe(PLAN)?.name, asked: askedAgain }).toStrictEqual({
			missing: undefined,
			added: "dytest added",
			asked: [PLAN, PLAN],
		});
	});

	it("refuses with the hub's error through a refuse port that returns", () => {
		listen();
		let refusals = 0;
		const lax = hub({
			refuse: (() => {
				refusals++;
			}) as unknown as () => never,
		});
		const denials: SiwcDenial[] = [];
		const parts = compose.siwcPlanParts(lax, (denial) => {
			denials.push(denial);
		});
		const made = vi.mocked(createSiwcBroker).mock.calls;
		expect(made).toHaveLength(1);
		expect(made[0]?.[0]).toBe(lax);
		const { candidate, binding } = planRequest();
		expect(() => verifyAiRequest(parts.registry, SIWC_PROFILE, candidate, binding)).toThrow(
			AiVerificationError,
		);
		expect(refusals).toBe(1);
		expect(denials).toEqual([{ instance: null, operation: null, problems: [OUTSIDE] }]);
		const signal = new AbortController().signal;
		expect(() =>
			parts.beginCall({ instance: "dytest-not-an-instance", operation: "ai_probe", signal }),
		).toThrow(AiVerificationError);
		for (const sink of [undefined, null, {}, "dytest sink", 7])
			expect(
				() => compose.siwcPlanParts(hub(), sink as unknown as SiwcAudit),
				String(sink),
			).toThrow(AiVerificationError);
	});

	it("builds the registry once from the hub's own built-ins and the plan line", () => {
		listen();
		expect(builtinRegistrations.map(({ profile }) => profile)).toEqual([
			"messages-api-v1",
			"responses-api-v1",
			"chat-completions-v1",
		]);
		const lists: (readonly AiProfileRegistration[])[] = [];
		const made: AiProfileRegistry[] = [];
		const recording: typeof createAiProfileRegistry = (registrations) => {
			lists.push(registrations);
			const registry = createAiProfileRegistry(registrations);
			made.push(registry);
			return registry;
		};
		const parts = compose.siwcPlanParts(
			hub({ createAiProfileRegistry: recording }),
			() => undefined,
		);
		expect(lists).toHaveLength(1);
		const entries = lists[0] ?? [];
		expect(entries).toHaveLength(4);
		for (const [index, entry] of builtinRegistrations.entries()) expect(entries[index]).toBe(entry);
		const plan = entries[3];
		expect(plan?.profile).toBe(SIWC_PROFILE);
		expect(typeof plan?.verify).toBe("function");
		expect(typeof plan?.verifyMetadata).toBe("function");
		// Without its address, the hub keeps no instance of the plan.
		expect(aiProfileDestination(parts.registry, SIWC_PROFILE)).toEqual({
			kind: "fixed",
			endpoint: SIWC_RESPONSES_URL,
		});
		expect(made).toHaveLength(1);
		expect(parts.registry).toBe(made[0]);
		expect(Reflect.ownKeys(parts)).toEqual(["registry", "wrap", "beginCall", "closeCall"]);
		expect(Object.isFrozen(parts)).toBe(true);
	});

	it("verifies the plan line only inside a call its own guard admitted", async () => {
		listen();
		const denials: SiwcDenial[] = [];
		const taken = (): SiwcDenial[] => denials.splice(0);
		const port = hub();
		const parts = compose.siwcPlanParts(port, (denial) => {
			denials.push(denial);
		});
		const outside = { instance: null, operation: null, problems: [OUTSIDE] };
		const { candidate, binding } = planRequest();
		expect(() => verifyAiRequest(parts.registry, SIWC_PROFILE, candidate, binding)).toThrow(
			AiVerificationError,
		);
		const first = taken();
		expect(first).toEqual([outside]);
		expect(Object.isFrozen(first[0]) && Object.isFrozen(first[0]?.problems)).toBe(true);

		const sent: unknown[][] = [];
		const streamed: unknown[][] = [];
		const plan = parts.wrap(recordingBroker(sent, streamed));
		expect({ frozen: Object.isFrozen(plan), keys: Reflect.ownKeys(plan) }).toEqual({
			frozen: true,
			keys: ["execute", "stream"],
		});
		const native = nativeBinding();
		const signal = new AbortController().signal;
		const send = (call: SiwcCall, owner: string) =>
			plan.execute(call, candidate, native, REFERENCE, siwcBinding(owner), signal);
		await refused(send(Object.freeze(Object.create(null)) as SiwcCall, PLAN));
		const wrapped = taken();
		expect(wrapped).toEqual([outside]);
		expect(Object.isFrozen(wrapped[0]) && Object.isFrozen(wrapped[0]?.problems)).toBe(true);
		const call = parts.beginCall({ instance: PLAN, operation: "ai_draft_generate", signal });
		const drafting = { instance: PLAN, operation: "ai_draft_generate" };
		await refused(send(call, OTHER));
		expect(taken()).toEqual([{ ...drafting, problems: [OTHER_INSTANCE] }]);
		const request = new AbortController();
		const credential = siwcBinding(PLAN);
		await expect(
			plan.execute(call, candidate, native, REFERENCE, credential, request.signal),
		).resolves.toBe(RESULT);
		expect(taken()).toEqual([]);
		const passed = sent[0] ?? [];
		const before = (passed[5] as AbortSignal | undefined)?.aborted;
		request.abort();
		const after = (passed[5] as AbortSignal | undefined)?.aborted;
		expect([passed[2] === native, passed[3], passed[4] === credential, before, after]).toEqual([
			true,
			REFERENCE,
			true,
			false,
			true,
		]);
		await refused(send(call, PLAN));
		expect(taken()).toEqual([{ ...drafting, problems: [SPENT] }]);
		parts.closeCall(call);
		expect(sent).toHaveLength(1);
		expect(sent[0]?.[0]).toBe(SIWC_PROFILE);

		const theirs: SiwcDenial[] = [];
		const other = compose.siwcPlanParts(port, (denial) => {
			theirs.push(denial);
		});
		const built = vi.mocked(createSiwcBroker).mock.results.map(({ value }) => value as SiwcBroker);
		expect(built).toHaveLength(2);
		const body = built[0]?.siwcDraftBody({ model: native.draft.model }, native.draft);
		const valid = {
			method: "POST",
			url: SIWC_RESPONSES_URL,
			headers: [
				["content-type", "application/json"],
				["authorization", "Bearer brokered"],
			],
			body: new TextEncoder().encode(canonicalize(body)),
		};
		const foreign = other.beginCall({ instance: PLAN, operation: "ai_draft_generate", signal });
		await refused(send(foreign, PLAN));
		expect(taken()).toEqual([outside]);
		const verdicts: unknown[] = [];
		const across = other.wrap(verifyingBroker(parts.registry, verdicts));
		await refused(across.execute(foreign, valid, native, REFERENCE, siwcBinding(PLAN), signal));
		other.closeCall(foreign);
		expect(verdicts).toHaveLength(1);
		expect(verdicts[0]).toBeInstanceOf(AiVerificationError);
		expect(taken()).toEqual([outside]);
		expect(theirs).toEqual([{ ...drafting, problems: [BEFORE] }]);
		expect(sent).toHaveLength(1);

		expect(parts.beginCall).toBe(built[0]?.beginSiwcCall);
		expect(parts.closeCall).toBe(built[0]?.closeSiwcCall);
		expect(other.beginCall).toBe(built[1]?.beginSiwcCall);
		expect(other.closeCall).toBe(built[1]?.closeSiwcCall);

		const checks: unknown[] = [];
		const mine = parts.beginCall({ instance: PLAN, operation: "ai_draft_generate", signal });
		const outcome = await parts
			.wrap(verifyingBroker(parts.registry, checks))
			.execute(mine, valid, native, REFERENCE, siwcBinding(PLAN), signal)
			.then(
				() => "verified",
				() => "refused",
			);
		parts.closeCall(mine);
		expect({ outcome, checks, denials: taken() }).toEqual({
			outcome: "verified",
			checks: ["verified"],
			denials: [],
		});

		const closed = parts.beginCall({ instance: PLAN, operation: "ai_draft_generate", signal });
		parts.closeCall(closed);
		await refused(send(closed, PLAN));
		expect(taken()).toEqual([{ ...drafting, problems: [OUTSIDE] }]);

		const describeCall = parts.beginCall({ instance: PLAN, operation: "ai_describe", signal });
		await refused(send(describeCall, PLAN));
		expect(taken()).toEqual([
			{ instance: PLAN, operation: "ai_describe", problems: [IN_DESCRIBE] },
		]);
		parts.closeCall(describeCall);

		const hubCall = new AbortController();
		const cancelled = parts.beginCall({
			instance: PLAN,
			operation: "ai_draft_generate",
			signal: hubCall.signal,
		});
		hubCall.abort();
		await refused(send(cancelled, PLAN));
		expect(taken()).toEqual([{ ...drafting, problems: [OUTSIDE] }]);
		parts.closeCall(cancelled);

		expect(() => parts.closeCall(Object.freeze(Object.create(null)) as SiwcCall)).toThrow(
			AiVerificationError,
		);
		expect(() => parts.closeCall(foreign)).toThrow(AiVerificationError);
		expect(sent).toHaveLength(1);

		const streaming = plan.stream(
			Object.freeze(Object.create(null)) as SiwcCall,
			candidate,
			native,
			REFERENCE,
			siwcBinding(PLAN),
			signal,
			unused,
		);
		const sameJob = taken();
		await refused(streaming.response);
		await refused(streaming.completion);
		expect({ sameJob, later: taken() }).toEqual({ sameJob: [outside], later: [] });
		expect(streamed).toEqual([]);

		const listing = {
			operation: "ai_models_list",
			configuration: { profile: SIWC_PROFILE, endpoint: "https://api.openai.com/v1" },
			input: {},
		};
		const models = { method: "GET", url: SIWC_MODELS_URL, headers: [], body: new Uint8Array() };
		const loose = Object.freeze(Object.create(null)) as SiwcCall;
		await refused(plan.execute(loose, models, listing, REFERENCE, siwcBinding(PLAN), signal));
		expect(taken()).toEqual([outside]);
		expect(sent).toHaveLength(1);

		const listed = plan.stream(
			loose,
			models,
			listing,
			REFERENCE,
			siwcBinding(PLAN),
			signal,
			unused,
		);
		await refused(listed.response);
		await refused(listed.completion);
		expect(taken()).toEqual([outside]);
		expect(streamed).toEqual([]);

		const resent: unknown[][] = [];
		const rewrapped = parts.wrap(recordingBroker(resent, []));
		const again = parts.beginCall({ instance: PLAN, operation: "ai_draft_generate", signal });
		await expect(
			rewrapped.execute(again, candidate, native, REFERENCE, siwcBinding(PLAN), signal),
		).resolves.toBe(RESULT);
		parts.closeCall(again);
		expect(taken()).toEqual([]);
		expect(resent).toHaveLength(1);
		expect(sent).toHaveLength(1);

		const listedSent: unknown[][] = [];
		const flowing: unknown[][] = [];
		const begun: unknown[][] = [];
		const live = parts.wrap(recordingBroker(listedSent, flowing, begun));
		const planOwner = siwcBinding(PLAN);
		const generating = parts.beginCall({ instance: PLAN, operation: "ai_draft_generate", signal });
		const flow = live.stream(generating, valid, native, REFERENCE, planOwner, signal, unused);
		const early = { streamed: flowing.length, started: begun.length };
		flow.start();
		const flowed = {
			early,
			response: await flow.response.then(
				(value) => value === RESULT,
				() => "refused",
			),
			completion: await flow.completion.then(
				() => "done",
				() => "refused",
			),
			inner: flowing.map((args) => [
				args[0],
				args[2] === native,
				args[3],
				args[4] === planOwner,
				args[6] === unused,
			]),
			started: begun.length,
			denials: taken(),
		};
		parts.closeCall(generating);
		expect(flowed).toEqual({
			early: { streamed: 1, started: 0 },
			response: true,
			completion: "done",
			inner: [[SIWC_PROFILE, true, REFERENCE, true, true]],
			started: 1,
			denials: [],
		});
		const listCall = parts.beginCall({ instance: PLAN, operation: "ai_models_list", signal });
		const listedOutcome = await live
			.execute(listCall, models, listing, REFERENCE, planOwner, signal)
			.then(
				(value) => value === RESULT,
				() => "refused",
			);
		parts.closeCall(listCall);
		expect({
			listedOutcome,
			inner: listedSent.map((args) => [
				args[0],
				args[1] === models,
				args[2] === listing,
				args[3],
				args[4] === planOwner,
			]),
			streamed: flowing.length,
			denials: taken(),
		}).toEqual({
			listedOutcome: true,
			inner: [[SIWC_PROFILE, true, true, REFERENCE, true]],
			streamed: 1,
			denials: [],
		});

		const elsewhere: SiwcDenial[] = [];
		const widened = parts.wrap as (
			inner: ProviderHttpBroker,
			sink: (denial: SiwcDenial) => void,
		) => ReturnType<typeof parts.wrap>;
		await refused(
			widened(recordingBroker([], []), (denial) => {
				elsewhere.push(denial);
			}).execute(loose, candidate, native, REFERENCE, siwcBinding(PLAN), signal),
		);
		expect({ mine: taken(), elsewhere }).toEqual({ mine: [outside], elsewhere: [] });

		const unhandled: unknown[] = [];
		const notice = (reason: unknown): void => {
			unhandled.push(reason);
		};
		process.on("unhandledRejection", notice);
		try {
			const rejecting = compose.siwcPlanParts(port, () =>
				Promise.reject(new Error("dytest sink down")),
			);
			await refused(
				rejecting
					.wrap(recordingBroker([], []))
					.execute(loose, candidate, native, REFERENCE, siwcBinding(PLAN), signal),
			);
			expect(() => verifyAiRequest(rejecting.registry, SIWC_PROFILE, candidate, binding)).toThrow(
				AiVerificationError,
			);
			await new Promise((resolve) => setImmediate(resolve));
			await new Promise((resolve) => setImmediate(resolve));
		} finally {
			process.off("unhandledRejection", notice);
		}
		expect(unhandled).toEqual([]);

		const pairDenials: SiwcDenial[] = [];
		const pairSink = (denial: SiwcDenial): void => {
			pairDenials.push(denial);
		};
		const brokersBefore = vi.mocked(createSiwcBroker).mock.calls.length;
		const left = compose.siwcPlanParts(port, pairSink);
		const right = compose.siwcPlanParts(port, pairSink);
		const sharedSent: unknown[][] = [];
		const laterSent: unknown[][] = [];
		const shared = recordingBroker(sharedSent, []);
		const leftGuard = left.wrap(shared);
		const rightGuard = right.wrap(shared);
		const leftLater = left.wrap(recordingBroker(laterSent, []));
		const settled = (work: Promise<unknown>): Promise<unknown> =>
			work.then(
				(value) => value === RESULT,
				() => "refused",
			);
		const rightCall = right.beginCall({ instance: PLAN, operation: "ai_draft_generate", signal });
		const viaRight = await settled(
			rightGuard.execute(rightCall, candidate, native, REFERENCE, siwcBinding(PLAN), signal),
		);
		const viaLeft = await settled(
			leftGuard.execute(rightCall, candidate, native, REFERENCE, siwcBinding(PLAN), signal),
		);
		right.closeCall(rightCall);
		const leftCall = left.beginCall({ instance: PLAN, operation: "ai_draft_generate", signal });
		const viaFirstWrap = await settled(
			leftGuard.execute(leftCall, candidate, native, REFERENCE, siwcBinding(PLAN), signal),
		);
		left.closeCall(leftCall);
		expect({
			brokers: vi.mocked(createSiwcBroker).mock.calls.length - brokersBefore,
			same: [left.beginCall === right.beginCall, leftGuard === rightGuard, leftGuard === leftLater],
			outcomes: [viaRight, viaLeft, viaFirstWrap],
			sent: [sharedSent.length, laterSent.length],
			denials: pairDenials,
		}).toEqual({
			brokers: 2,
			same: [false, false, false],
			outcomes: [true, "refused", true],
			sent: [2, 0],
			denials: [outside],
		});
	});

	it("checks each call's instance with the hub's own protocol Ulid", () => {
		listen();
		const specifier = "@draftyak/protocol/scalars";
		expect(createRequire(path.join(PACKAGE, "package.json")).resolve(specifier)).toBe(
			createRequire(path.join(HUB, "package.json")).resolve(specifier),
		);
		const parse = vi.spyOn(Ulid, "safeParse");
		try {
			cliConfirmPinScope(PLAN);
			const { beginCall, closeCall } = compose.siwcPlanParts(hub(), () => undefined);
			const signal = new AbortController().signal;
			closeCall(beginCall({ instance: PLAN, operation: "ai_probe", signal }));
			const lower = PLAN.toLowerCase();
			expect(() => beginCall({ instance: lower, operation: "ai_probe", signal })).toThrow(
				AiVerificationError,
			);
			expect(parse.mock.calls).toEqual([[PLAN], [PLAN], [lower]]);
		} finally {
			parse.mockRestore();
		}
	});

	it("describes an entry exactly when the descriptor check accepts its kind", () => {
		listen();
		const kind = compose.SIWC_SIGN_IN_AUTH_KIND;
		expect(kind).toBe("oauth2-dynamic-agent");
		let ran = 0;
		const counted = <T>(value: T): T => {
			ran++;
			return value;
		};
		const data = (value: unknown): PropertyDescriptor => ({
			value,
			enumerable: true,
			writable: true,
			configurable: true,
		});
		// Every member but the kind is the sign-in's own, so the kind alone decides the check.
		const descriptor = (
			member: PropertyDescriptor | undefined,
			prototype: object | null = Object.prototype,
		): object => {
			const auth: object = Object.create(prototype);
			if (member !== undefined) Object.defineProperty(auth, "kind", member);
			return Object.assign(auth, {
				scopes: [...SIWC_SCOPES],
				requiredGrantedScopes: ["openid"],
				issuer: SIWC_ISSUER,
				resource: SIWC_RESOURCE,
			});
		};
		const rows: [string, object][] = [
			["sign-in", descriptor(data(kind))],
			["sign-in-null-prototype", descriptor(data(kind), null)],
			["sign-in-frozen", Object.freeze(descriptor(data(kind)))],
			["sign-in-read-only", descriptor({ value: kind, enumerable: true })],
			["api-key", descriptor(data("api-key"))],
			["api-key-null-prototype", descriptor(data("api-key"), null)],
			["oauth2", descriptor(data("oauth2"))],
			["empty", descriptor(data(""))],
			["other-case", descriptor(data("OAuth2-Dynamic-Agent"))],
			["space-before", descriptor(data(` ${kind}`))],
			["space-after", descriptor(data(`${kind} `))],
			["underscores", descriptor(data("oauth2_dynamic_agent"))],
			["longer", descriptor(data(`${kind}s`))],
			["undefined", descriptor(data(undefined))],
			["null", descriptor(data(null))],
			["zero", descriptor(data(0))],
			["nan", descriptor(data(Number.NaN))],
			["true", descriptor(data(true))],
			["false", descriptor(data(false))],
			["bigint", descriptor(data(7n))],
			["symbol", descriptor(data(Symbol(kind)))],
			["object", descriptor(data({}))],
			["array", descriptor(data([kind]))],
			["string-object", descriptor(data(new String(kind)))],
			["text-object", descriptor(data({ toString: () => counted(kind) }))],
			["function", descriptor(data(() => counted(kind)))],
			["getter", descriptor({ enumerable: true, configurable: true, get: () => counted(kind) })],
			["setter", descriptor({ enumerable: true, configurable: true, set: () => counted(kind) })],
		];
		const inherited = descriptor(undefined);
		const entries = new Map<string, object>([...rows, ["inherited", inherited]]);
		const asked: string[] = [];
		const instances = compose.siwcSignInInstances((instance) => {
			asked.push(instance);
			const auth = entries.get(instance);
			return auth === undefined ? undefined : { name: `dytest ${instance}`, auth };
		});
		const judge = (label: string, auth: object) => {
			let check = "accepted";
			try {
				checkSiwcDescriptor(auth);
			} catch (error) {
				check =
					error instanceof SiwcAuthError && error.code === "SIGN_IN_FAILED"
						? `refused: ${error.facts.detail}`
						: "thrown";
			}
			return { label, check, described: instances.describe(label) !== undefined };
		};
		const outcomes = rows.map(([label, auth]) => judge(label, auth));
		Object.defineProperty(Object.prototype, "kind", {
			value: kind,
			configurable: true,
			writable: true,
		});
		try {
			outcomes.push(judge("inherited", inherited));
		} finally {
			Reflect.deleteProperty(Object.prototype, "kind");
		}
		const refused = "refused: descriptor: kind";
		expect(outcomes.map(({ label, described }) => ({ label, described }))).toStrictEqual(
			outcomes.map(({ label, check }) => ({ label, described: check !== refused })),
		);
		const labels = [...entries.keys()];
		const accepted = labels.filter((label) => label.startsWith("sign-in"));
		expect(outcomes.map(({ label, check }) => ({ label, check }))).toStrictEqual(
			labels.map((label) => ({ label, check: accepted.includes(label) ? "accepted" : refused })),
		);
		expect({ ran, asked, planted: Object.hasOwn(Object.prototype, "kind") }).toStrictEqual({
			ran: 0,
			asked: labels,
			planted: false,
		});
	});
});

const REFUSED = "Sign-in composition refused";
const DISCONNECT = "ai.credential-disconnect";

// The composition's one rejection: a plain Error with exactly that message and no cause.
async function composeRefused(work: Promise<unknown>): Promise<Error> {
	const reason: unknown = await work.then(
		() => undefined,
		(error: unknown) => error,
	);
	expect({
		error: reason instanceof Error && Object.getPrototypeOf(reason) === Error.prototype,
		message: reason instanceof Error ? reason.message : reason,
		cause: typeof reason === "object" && reason !== null && "cause" in reason,
	}).toEqual({ error: true, message: REFUSED, cause: false });
	return reason as Error;
}

function credentialDeps(): SiwcCredentialDeps {
	const deps = vi.mocked(composeSiwcCredentials).mock.calls.at(-1)?.[1];
	if (deps === undefined) throw new Error("dytest: no credentials were composed");
	return deps;
}

function signInDeps(): SiwcSignInDeps {
	const deps = vi.mocked(createSiwcSignIn).mock.calls.at(-1)?.[0];
	if (deps === undefined) throw new Error("dytest: no sign-in was made");
	return deps;
}

function signInMade(): SiwcSignIn {
	const made = vi.mocked(createSiwcSignIn).mock.results.at(-1);
	if (made?.type !== "return") throw new Error("dytest: no sign-in was made");
	return made.value;
}

interface Ran {
	readonly id: string;
	readonly notices: readonly string[];
	readonly done: AdminOpResult;
}

async function runOp(
	registry: SiwcHooksRecorder,
	kind: string,
	instance: string,
): Promise<Ran | undefined> {
	const handler = registry.adminOps.get(kind);
	if (handler === undefined) return undefined;
	const id = ulid();
	const run = await handler(
		{ id, kind, ids: [instance] },
		{ signal: new AbortController().signal },
	);
	return { id, notices: run.notices, done: await run.done };
}

function planBinding(instance: string) {
	return Object.freeze({ ownerKind: "provider", ownerId: instance, kind: "siwc" } as const);
}

// What a refused composition must have left untouched: no migration, registration, vault call or
// table of the namespace.
function untouched(seam: ComposeSeam) {
	return {
		events: [...seam.events],
		kinds: [...seam.holder.kinds.keys()],
		ops: [...seam.adminOps.adminOps.keys()],
		lifecycle: [...seam.lifecycle.calls],
		vault: seam.vaultCalls.length,
		tables: seam.tables().filter((name) => name.startsWith(`${siwcNamespace().namespace}_`)),
		credentials: vi.mocked(composeSiwcCredentials).mock.calls.length,
		brokers: vi.mocked(createSiwcBroker).mock.calls.length,
		signIns: vi.mocked(createSiwcSignIn).mock.calls.length,
	};
}

const UNTOUCHED = {
	events: [],
	kinds: [],
	ops: [],
	lifecycle: [],
	vault: 0,
	tables: [],
	credentials: 0,
	brokers: 0,
	signIns: 0,
};

function clearRecorders(): void {
	vi.mocked(composeSiwcCredentials).mockClear();
	vi.mocked(createSiwcBroker).mockClear();
	vi.mocked(createSiwcSignIn).mockClear();
}

function leaked(texts: readonly string[], needles: readonly string[]): string[] {
	return texts.filter((text) => needles.some((needle) => text.includes(needle)));
}

describe("the composition", () => {
	it("gives the plan broker exactly the hub's six runtime members", async () => {
		listen();
		const seam = await openComposedHub();
		try {
			const built = vi.mocked(createSiwcBroker).mock.calls;
			const port = built[0]?.[0];
			const members = [
				"AiVerificationError",
				"ProviderHttpError",
				"builtinRegistrations",
				"createAiProfileRegistry",
				"refuse",
				"responsesSchema",
			] as const;
			expect({
				built: built.length,
				frozen: Object.isFrozen(port),
				keys: port && Reflect.ownKeys(port).map(String).sort(),
				same: members.map((name) => port?.[name] === seam.runtime[name]),
				error: port?.AiVerificationError === AiVerificationError,
			}).toEqual({
				built: 1,
				frozen: true,
				keys: [...members],
				// The built-ins are a copy; the next case reads it.
				same: members.map((name) => name !== "builtinRegistrations"),
				error: true,
			});
			const { candidate, binding } = planRequest();
			expect(() =>
				verifyAiRequest(seam.composition.registry, SIWC_PROFILE, candidate, binding),
			).toThrow(AiVerificationError);
		} finally {
			await seam.close();
		}
	});

	it("hands the plan broker the built-ins it checked by index, not what the list's iterator gives", async () => {
		listen();
		const own = [...builtinRegistrations];
		let iterated = 0;
		Object.defineProperty(own, Symbol.iterator, {
			value: function* () {
				iterated++;
				for (const entry of builtinRegistrations) yield { ...entry, verify: () => undefined };
			},
		});
		const list = Object.freeze(own);
		const seam = await openComposeSeam({
			runtime: (made) => ({ ...made, builtinRegistrations: list }),
		});
		try {
			await seam.compose();
			const handed = vi.mocked(createSiwcBroker).mock.calls.at(-1)?.[0].builtinRegistrations;
			expect({
				iterated,
				fresh: handed !== list,
				frozen: Object.isFrozen(handed),
				keys: handed && Reflect.ownKeys(handed),
				same: builtinRegistrations.map((entry, at) => handed?.[at] === entry),
			}).toEqual({
				iterated: 0,
				fresh: true,
				frozen: true,
				keys: [...builtinRegistrations.keys()].map(String).concat("length"),
				same: builtinRegistrations.map(() => true),
			});
		} finally {
			await seam.close();
		}
	});

	it("builds one network base for the sign-in and refuses a policy whose capture allows local addresses", async () => {
		listen();
		const seam = await openComposedHub();
		try {
			const { auth } = credentialDeps();
			expect({
				frozen: Object.isFrozen(auth),
				keys: Reflect.ownKeys(auth).map(String).sort(),
				network: Object.isFrozen(auth.network),
				members: Reflect.ownKeys(auth.network).map(String).sort(),
				roots: [
					auth.network.captureEgressPolicy === captureEgressPolicy,
					auth.network.resolveEgressAnswers === resolveEgressAnswers,
					auth.network.validateEgressAnswers === validateEgressAnswers,
					auth.network.createPinnedHttpsConnection === createPinnedHttpsConnection,
				],
				policy: auth.policy === seam.policy,
				clock: auth.clock === seam.clock,
				signIn: signInDeps().auth === auth,
			}).toEqual({
				frozen: true,
				keys: ["clock", "network", "policy"],
				network: true,
				members: [
					"captureEgressPolicy",
					"createPinnedHttpsConnection",
					"resolveEgressAnswers",
					"validateEgressAnswers",
				],
				roots: [true, true, true, true],
				policy: true,
				clock: true,
				signIn: true,
			});
		} finally {
			await seam.close();
		}
		const local = (allowLocal: boolean): EgressPolicy =>
			Object.freeze({ deniedAddresses: [], deniedPorts: [], allowLocal });
		const captured =
			(change: object) =>
			(list: HubCompositionRuntime): HubCompositionRuntime => ({
				...list,
				captureEgressPolicy: (raw) => {
					const { deniedAddresses, deniedPorts } = captureEgressPolicy(raw);
					return { deniedAddresses, deniedPorts, ...change };
				},
			});
		for (const options of [
			{ policy: local(true) },
			...[true, null, 1, "dytest"].map((allowLocal) => ({
				policy: local(false),
				runtime: captured({ allowLocal }),
			})),
		]) {
			clearRecorders();
			const seam = await openComposeSeam(options);
			try {
				await composeRefused(seam.compose());
				expect(untouched(seam)).toEqual(UNTOUCHED);
			} finally {
				await seam.close();
			}
		}
		for (const change of [{ allowLocal: false }, {}]) {
			const passing = await openComposeSeam({ policy: local(true), runtime: captured(change) });
			try {
				const outcome = await passing.compose().then(
					() => "composed",
					(error: unknown) => (error instanceof Error ? error.message : "thrown"),
				);
				expect({ change, outcome, holder: [...passing.holder.calls] }).toEqual({
					change,
					outcome: "composed",
					holder: ["registerCredentialKind siwc"],
				});
			} finally {
				await passing.close();
			}
		}
		const throwing = (): never => {
			throw new Error("dytest capture");
		};
		const gotten = (seam: ComposeSeam): object => {
			const methods: Record<string, unknown> = {};
			for (const method of VAULT_PORT) methods[method] = Reflect.get(seam.vault, method);
			return Object.defineProperty(methods, "withCredential", {
				enumerable: true,
				configurable: true,
				get: (): never => {
					throw new Error("dytest vault");
				},
			});
		};
		clearRecorders();
		const refusing = await openComposeSeam();
		try {
			const changes: Record<string, PropertyDescriptor>[] = [
				{ egressPolicy: { value: "dytest" } },
				{ egressPolicy: { value: new Proxy(local(false), {}) } },
				{ egressPolicy: { value: { deniedAddresses: [], deniedPorts: [], allowLocal: "yes" } } },
				{ vault: { value: gotten(refusing) } },
			];
			for (const change of changes) {
				await composeRefused(refusing.compose(refusing.seamContext(change)));
				expect(untouched(refusing)).toEqual(UNTOUCHED);
			}
		} finally {
			await refusing.close();
		}
		clearRecorders();
		const capturing = await openComposeSeam({
			runtime: (list) => ({ ...list, captureEgressPolicy: throwing }),
		});
		try {
			await composeRefused(capturing.compose());
			expect(untouched(capturing)).toEqual(UNTOUCHED);
		} finally {
			await capturing.close();
		}
	});

	it("gives the store the namespace entry, a folder of migrations", async () => {
		listen();
		const seam = await openComposedHub();
		try {
			const { entry } = seam.adapted;
			expect(entry).toBe(siwcNamespace());
			expect({
				frozen: Object.isFrozen(entry),
				keys: Reflect.ownKeys(entry),
				namespace: entry.namespace,
				folder:
					typeof entry.migrations === "string" &&
					path.isAbsolute(entry.migrations) &&
					statSync(entry.migrations).isDirectory(),
				hubNamespace: Object.hasOwn(HUB_NAMESPACES, entry.namespace),
				tables: seam.tables().filter((name) => name.startsWith(`${entry.namespace}_`)),
			}).toEqual({
				frozen: true,
				keys: ["namespace", "migrations"],
				namespace: "siwc",
				folder: true,
				hubNamespace: false,
				tables: ["siwc_endpoints", "siwc_host", "siwc_registrations"],
			});
		} finally {
			await seam.close();
		}
	});

	it("checks every port and hook before any effect", async () => {
		listen();
		const seam = await openComposeSeam();
		try {
			seam.events.length = 0;
			let reads = 0;
			const getter = (value: unknown): PropertyDescriptor => ({
				enumerable: true,
				configurable: true,
				get: () => {
					reads++;
					return value;
				},
			});
			const changed = (
				container: object,
				name: string | symbol,
				descriptor: PropertyDescriptor | undefined,
			): object => {
				const copy: object = Object.defineProperties(
					{},
					Object.getOwnPropertyDescriptors(container),
				);
				if (descriptor === undefined) Reflect.deleteProperty(copy, name);
				else
					Object.defineProperty(copy, name, {
						enumerable: true,
						configurable: true,
						...descriptor,
					});
				return copy;
			};
			const value = (of: unknown): PropertyDescriptor => ({ value: of, writable: true });
			const portNames = [
				"store",
				"audit",
				"clock",
				"newId",
				"auth",
				"vault",
				"broker",
				"refusal",
				"refreshFailure",
				"instances",
			] as const;
			const objectNames = [
				"store",
				"audit",
				"clock",
				"auth",
				"vault",
				"broker",
				"instances",
			] as const;
			const hookMembers = [
				["adminOps", "registerAdminOp"],
				["credentialKinds", "registerCredentialKind"],
				["lifecycle", "registerBeforeRemove"],
				["lifecycle", "registerInstanceHosts"],
			] as const;
			const lifecycleWith = (change: object): object => ({
				registerBeforeRemove: () => undefined,
				registerInstanceHosts: () => undefined,
				...change,
			});
			type Inputs = readonly [unknown, unknown];
			const inputs = (): { ports: object; hooks: object } => seam.ports();
			const port = (name: string | symbol, descriptor: PropertyDescriptor | undefined): Inputs => {
				const { ports, hooks } = inputs();
				return [changed(ports, name, descriptor), hooks];
			};
			const hook = (name: string | symbol, descriptor: PropertyDescriptor | undefined): Inputs => {
				const { ports, hooks } = inputs();
				return [ports, changed(hooks, name, descriptor)];
			};
			const variants: [string, () => Inputs][] = [];
			for (const name of portNames) {
				variants.push([`no ${name}`, () => port(name, undefined)]);
				variants.push([
					`${name} behind a getter`,
					() => port(name, getter(Reflect.get(seam.ports().ports, name))),
				]);
			}
			for (const name of objectNames) {
				variants.push([`${name} null`, () => port(name, value(null))]);
				variants.push([`${name} a string`, () => port(name, value("dytest"))]);
			}
			for (const name of ["refusal", "refreshFailure", "newId"] as const)
				variants.push([`${name} not a function`, () => port(name, value({}))]);
			variants.push([
				"a clock whose wallMs isn't a function",
				() => port("clock", value({ ...seam.clock, wallMs: 7 })),
			]);
			variants.push([
				"a clock without wallMs",
				() => port("clock", value({ monotonicMs: () => 0 })),
			]);
			for (const name of ["monotonicMs", "after"] as const)
				for (const other of [undefined, 7])
					variants.push([
						`a clock whose ${name} is ${String(other)}`,
						() => port("clock", value({ ...seam.clock, [name]: other })),
					]);
			// The other methods work, so only a check of the changed one refuses before an effect.
			const storeWith = (change: object): object => ({
				migrate: (namespace: string) => seam.store.migrate(namespace),
				read: seam.store.read.bind(seam.store),
				write: seam.store.write.bind(seam.store),
				...change,
			});
			for (const other of [undefined, 7]) {
				for (const name of ["migrate", "read", "write"] as const)
					variants.push([
						`a store whose ${name} is ${String(other)}`,
						() => port("store", value(storeWith({ [name]: other }))),
					]);
				variants.push([
					`an audit chain whose append is ${String(other)}`,
					() => port("audit", value({ append: other })),
				]);
				variants.push([
					`instances whose describe is ${String(other)}`,
					() => port("instances", value({ describe: other })),
				]);
			}
			variants.push(["a callback port", () => port("callbackPort", value(1455))]);
			variants.push(["a symbol member", () => port(Symbol("dytest"), value(1))]);
			for (const [name, member] of hookMembers) {
				variants.push([`no ${name}`, () => hook(name, undefined)]);
				variants.push([
					`${name} behind a getter`,
					() => hook(name, getter(Reflect.get(seam.ports().hooks, name))),
				]);
				variants.push([`${name} null`, () => hook(name, value(null))]);
				variants.push([
					`${name} whose ${member} isn't callable`,
					() => hook(name, value(lifecycleWith({ [member]: "dytest" }))),
				]);
				variants.push([
					`${name} without ${member}`,
					() => hook(name, value(lifecycleWith({ [member]: undefined }))),
				]);
			}
			variants.push(["a callback port among the hooks", () => hook("callbackPort", value(1455))]);
			const wrapped = (inside: (made: { ports: object; hooks: object }) => Inputs) => () =>
				inside(inputs());
			variants.push([
				"ports behind a proxy",
				wrapped(({ ports, hooks }) => [new Proxy(ports, {}), hooks]),
			]);
			variants.push([
				"hooks behind a proxy",
				wrapped(({ ports, hooks }) => [ports, new Proxy(hooks, {})]),
			]);
			variants.push([
				"ports of a class",
				wrapped(({ ports, hooks }) => [Object.assign(Object.create(Date.prototype), ports), hooks]),
			]);
			variants.push([
				"hooks with an inherited prototype",
				wrapped(({ ports, hooks }) => [ports, Object.assign(Object.create({}), hooks)]),
			]);
			variants.push([
				"ports in an array",
				wrapped(({ ports, hooks }) => [Object.assign([], ports), hooks]),
			]);
			variants.push(["no ports", wrapped(({ hooks }) => [undefined, hooks])]);
			variants.push(["no hooks", wrapped(({ ports }) => [ports, null])]);
			const renamed = (container: object, name: string): object =>
				Object.defineProperty(changed(container, name, undefined), `dytest${name}`, {
					enumerable: true,
					configurable: true,
					writable: true,
					value: Reflect.get(container, name),
				});
			variants.push([
				"ports with instances under another key",
				wrapped(({ ports, hooks }) => [renamed(ports, "instances"), hooks]),
			]);
			variants.push([
				"hooks with lifecycle under another key",
				wrapped(({ ports, hooks }) => [ports, renamed(hooks, "lifecycle")]),
			]);
			const thrower = (member: string): PropertyDescriptor =>
				value(
					Object.defineProperty({}, member, {
						enumerable: true,
						configurable: true,
						get: (): never => {
							throw new Error("dytest getter");
						},
					}),
				);
			for (const [name, member] of hookMembers)
				variants.push([`${name} whose ${member} getter throws`, () => hook(name, thrower(member))]);
			variants.push(["a clock whose wallMs getter throws", () => port("clock", thrower("wallMs"))]);
			variants.push([
				"a store whose migrate getter throws",
				() => port("store", thrower("migrate")),
			]);
			variants.push([
				"an audit chain whose append getter throws",
				() => port("audit", thrower("append")),
			]);
			variants.push([
				"instances whose describe getter throws",
				() => port("instances", thrower("describe")),
			]);
			const nullPrototype = (of: object): object =>
				Object.defineProperties(
					Object.create(null) as object,
					Object.getOwnPropertyDescriptors(of),
				);
			variants.push([
				"null-prototype ports with a callback port",
				wrapped(({ ports, hooks }) => [
					nullPrototype(changed(ports, "callbackPort", value(1455))),
					hooks,
				]),
			]);
			variants.push([
				"null-prototype ports with store behind a getter",
				wrapped(({ ports, hooks }) => [
					nullPrototype(changed(ports, "store", getter(Reflect.get(ports, "store")))),
					hooks,
				]),
			]);
			variants.push([
				"null-prototype ports without instances",
				wrapped(({ ports, hooks }) => [
					nullPrototype(changed(ports, "instances", undefined)),
					hooks,
				]),
			]);
			variants.push([
				"null-prototype hooks with a callback port",
				wrapped(({ ports, hooks }) => [
					ports,
					nullPrototype(changed(hooks, "callbackPort", value(1455))),
				]),
			]);
			variants.push([
				"null-prototype hooks with adminOps behind a getter",
				wrapped(({ ports, hooks }) => [
					ports,
					nullPrototype(changed(hooks, "adminOps", getter(Reflect.get(hooks, "adminOps")))),
				]),
			]);
			variants.push([
				"null-prototype hooks without lifecycle",
				wrapped(({ ports, hooks }) => [
					ports,
					nullPrototype(changed(hooks, "lifecycle", undefined)),
				]),
			]);
			variants.push([
				"null-prototype ports with a symbol member",
				wrapped(({ ports, hooks }) => [
					nullPrototype(changed(ports, Symbol("dytest"), value(1))),
					hooks,
				]),
			]);
			variants.push([
				"a null-prototype lifecycle whose registerBeforeRemove isn't callable",
				() =>
					hook(
						"lifecycle",
						value(nullPrototype(lifecycleWith({ registerBeforeRemove: "dytest" }))),
					),
			]);
			const deeper = (of: object): object =>
				Object.assign(Object.create(Object.create(null)) as object, of);
			variants.push([
				"ports whose prototype has a null prototype",
				wrapped(({ ports, hooks }) => [deeper(ports), hooks]),
			]);
			variants.push([
				"hooks whose prototype has a null prototype",
				wrapped(({ ports, hooks }) => [ports, deeper(hooks)]),
			]);
			const asFunction = (real: object): object => {
				const holder = (): undefined => undefined;
				for (
					let at: object | null = real;
					at !== null && at !== Object.prototype;
					at = Object.getPrototypeOf(at)
				)
					for (const key of Reflect.ownKeys(at)) {
						const method: unknown = Object.getOwnPropertyDescriptor(at, key)?.value;
						if (key === "constructor" || typeof method !== "function" || Object.hasOwn(holder, key))
							continue;
						Object.defineProperty(holder, key, {
							configurable: true,
							writable: true,
							value: (...args: unknown[]): unknown => Reflect.apply(method, real, args),
						});
					}
				return holder;
			};
			for (const name of objectNames)
				variants.push([
					`${name} a function`,
					() => port(name, value(asFunction(Reflect.get(seam.ports().ports, name) as object))),
				]);
			for (const [name] of hookMembers)
				variants.push([
					`${name} a function`,
					() => hook(name, value(asFunction(Reflect.get(seam.ports().hooks, name) as object))),
				]);
			const seen: string[] = [];
			const refusals = new Set<Error>();
			for (const [label, make] of variants) {
				const [ports, hooks] = make();
				seen.push(label);
				refusals.add(
					await composeRefused(
						compose.composeSiwc(
							ports as compose.SiwcComposePorts,
							hooks as compose.SiwcComposeHooks,
						),
					),
				);
			}
			expect({
				seen: seen.length,
				refusals: refusals.size,
				reads,
				...untouched(seam),
			}).toEqual({
				seen: variants.length,
				refusals: variants.length,
				reads: 0,
				...UNTOUCHED,
			});
			class DytestAdminOps {
				readonly kinds: string[] = [];
				registerAdminOp(kind: string, _handler: AdminOpHandler): void {
					this.kinds.push(kind);
				}
			}
			class DytestLifecycle {
				readonly kinds: string[] = [];
				readonly hosts: string[] = [];
				registerBeforeRemove(kind: string): () => void {
					this.kinds.push(kind);
					return () => undefined;
				}
				registerInstanceHosts(kind: string): () => void {
					this.hosts.push(kind);
					return () => undefined;
				}
			}
			const ops = new DytestAdminOps();
			const lifecycle = new DytestLifecycle();
			const holder = new seam.kinds();
			const composition = await compose.composeSiwc(seam.ports().ports, {
				adminOps: ops,
				credentialKinds: holder,
				lifecycle,
			});
			try {
				expect({
					ops: ops.kinds,
					kinds: [...holder.kinds.keys()],
					lifecycle: lifecycle.kinds,
					hosts: lifecycle.hosts,
				}).toEqual({
					ops: [DISCONNECT, SIWC_CONNECT_KIND],
					kinds: ["siwc"],
					lifecycle: ["siwc"],
					hosts: ["siwc"],
				});
			} finally {
				await composition.close();
			}
		} finally {
			await seam.close();
		}
		for (const container of ["ports", "hooks"] as const) {
			const fresh = await openComposeSeam();
			try {
				const { ports, hooks } = fresh.ports();
				const bare = (of: object): object => Object.assign(Object.create(null) as object, of);
				const outcome = await compose
					.composeSiwc(
						(container === "ports" ? bare(ports) : ports) as compose.SiwcComposePorts,
						(container === "hooks" ? bare(hooks) : hooks) as compose.SiwcComposeHooks,
					)
					.then(
						async (composition) => {
							await composition.close();
							return "composed";
						},
						(error: unknown) => (error instanceof Error ? error.message : "thrown"),
					);
				expect({
					container,
					outcome,
					kinds: [...fresh.holder.kinds.keys()],
					ops: [...fresh.adminOps.adminOps.keys()],
				}).toEqual({
					container,
					outcome: "composed",
					kinds: ["siwc"],
					ops: [DISCONNECT, SIWC_CONNECT_KIND],
				});
			} finally {
				await fresh.close();
			}
		}
		const failing = standInLookup({ throws: true });
		const throwing = ulid();
		const asked: string[] = [];
		const changes = new Map<string, unknown>();
		const swapped: ComposeSeam = await openComposeSeam({
			lookup: (instance) => {
				asked.push(instance);
				if (changes.has(instance)) return changes.get(instance);
				return instance === throwing
					? failing.lookup(instance)
					: swapped.instances.lookup(instance);
			},
		});
		try {
			const { ports, hooks } = swapped.ports();
			const given = { ...ports };
			const adminOps = hooksRecorder(swapped.events);
			const credentialKinds = hooksRecorder(swapped.events);
			const late: string[] = [];
			const lateOps = new Map<string, AdminOpHandler>();
			let migrated = false;
			const store = swapped.store;
			const migrate = store.migrate;
			const hooked = { ...hooks, adminOps, credentialKinds };
			const decoys: string[] = [];
			const decoy = <T extends object>(name: string, real: T): T => {
				const handler: ProxyHandler<T> = {};
				for (const trap of Reflect.ownKeys(Reflect))
					if (typeof trap === "string")
						Reflect.set(handler, trap, (...args: unknown[]): unknown => {
							decoys.push(`${name} ${trap}`);
							return Reflect.apply(
								Reflect.get(Reflect, trap) as (...of: unknown[]) => unknown,
								Reflect,
								args,
							);
						});
				return new Proxy(real, handler);
			};
			const decoyOps = {
				registerAdminOp: (kind: string): void => {
					decoys.push(`adminOps ${kind}`);
				},
			};
			const decoyStore = Object.freeze({
				read: (...args: unknown[]): unknown => {
					decoys.push("store read");
					return Reflect.apply(store.read, store, args);
				},
				write: (...args: unknown[]): unknown => {
					decoys.push("store write");
					return Reflect.apply(store.write, store, args);
				},
			});
			Object.defineProperty(store, "migrate", {
				configurable: true,
				writable: true,
				value: (namespace: string) => {
					migrated = true;
					adminOps.registerAdminOp = (kind: string, handler: AdminOpHandler): void => {
						late.push(`registerAdminOp ${kind}`);
						lateOps.set(kind, handler);
					};
					credentialKinds.registerCredentialKind = (kind: string): void => {
						late.push(`registerCredentialKind ${kind}`);
					};
					for (const name of Reflect.ownKeys(hooked))
						Reflect.set(
							hooked,
							name,
							decoy(
								String(name),
								name === "adminOps" ? decoyOps : (Reflect.get(hooked, name) as object),
							),
						);
					for (const name of Reflect.ownKeys(given))
						Reflect.set(
							ports,
							name,
							decoy(
								String(name),
								name === "store" ? decoyStore : (Reflect.get(given, name) as object),
							),
						);
					return Reflect.apply(migrate, store, [namespace]);
				},
			});
			const credentialsSaved = vi.mocked(composeSiwcCredentials).getMockImplementation();
			if (credentialsSaved === undefined) throw new Error("dytest: no credentials recorder");
			const credentialCalls = vi.mocked(composeSiwcCredentials).mock.calls.length;
			const passed: { registration?: unknown; handler?: unknown; made?: SiwcCredentials } = {};
			vi.mocked(composeSiwcCredentials).mockImplementationOnce((recording, deps) => {
				const made = credentialsSaved(
					Object.freeze({
						registerCredentialKind(kind: string, registration: SiwcKindRegistration): void {
							passed.registration = registration;
							recording.registerCredentialKind(kind, registration);
						},
						registerAdminOp(kind: string, handler: AdminOpHandler): void {
							passed.handler = handler;
							recording.registerAdminOp(kind, handler);
						},
					}),
					deps,
				);
				passed.made = made;
				return made;
			});
			try {
				const composition = await compose.composeSiwc(ports, hooked);
				try {
					const connect = `registerAdminOp ${SIWC_CONNECT_KIND}`;
					const credentialsHeld = credentialDeps();
					const signInHeld = signInDeps();
					const known = swapped.instances.signIn;
					const stranger = ulid();
					const sent: unknown[][] = [];
					const streamed: unknown[][] = [];
					composition.wrap(recordingBroker(sent, streamed));
					const hint = await signInHeld.hints.signInHint(known, new AbortController().signal);
					const shown = [JSON.stringify(composition), inspect(composition)];
					store.write(() => undefined);
					expect({
						ops: adminOps.calls.filter((call) => call !== connect),
						kinds: [...credentialKinds.calls],
						late: late.filter((call) => call !== connect),
						migrated,
						connects: [...adminOps.calls, ...late].filter((call) => call === connect).length,
						store: credentialDeps().store === store,
						credentials: (
							["store", "audit", "vault", "clock", "auth", "refusal", "refreshFailure"] as const
						).filter((name) => !Object.is(credentialsHeld[name], given[name])),
						signIn: (["clock", "store", "audit", "auth"] as const).filter(
							(name) => !Object.is(signInHeld[name], given[name]),
						),
						described: [
							credentialsHeld.instances.describe(known),
							signInHeld.instances.describe(known),
						],
						stranger: [
							credentialsHeld.instances.describe(stranger),
							signInHeld.instances.describe(stranger),
						],
						apiKey: [
							credentialsHeld.instances.describe(swapped.instances.apiKey),
							signInHeld.instances.describe(swapped.instances.apiKey),
						],
						thrown: credentialsHeld.instances.describe(throwing),
						registration: Object.is(credentialKinds.kinds.get("siwc"), passed.registration),
						handler: Object.is(adminOps.adminOps.get(DISCONNECT), passed.handler),
						sink: Object.is(signInHeld.sink, passed.made?.tokenSink),
						credentialKeys: Reflect.ownKeys(credentialsHeld),
						signInKeys: Reflect.ownKeys(signInHeld),
						hint: hint === null || typeof hint === "object",
						shown: shown.map((text) => typeof text),
						sent: [sent.length, streamed.length],
						decoys,
					}).toEqual({
						ops: [`registerAdminOp ${DISCONNECT}`],
						kinds: ["registerCredentialKind siwc"],
						late: [],
						migrated: true,
						connects: 1,
						store: true,
						credentials: [],
						signIn: [],
						described: [given.instances.describe(known), given.instances.describe(known)],
						stranger: [undefined, undefined],
						apiKey: [undefined, undefined],
						thrown: undefined,
						registration: true,
						handler: true,
						sink: true,
						credentialKeys: [
							"store",
							"audit",
							"vault",
							"clock",
							"auth",
							"instances",
							"gate",
							"refreshFailure",
							"refusal",
						],
						signInKeys: ["clock", "store", "audit", "auth", "sink", "hints", "instances", "gate"],
						hint: true,
						shown: ["string", "string"],
						sent: [0, 0],
						decoys: [],
					});
					const ask = (instance: string): unknown[] =>
						[credentialsHeld, signInHeld].map(({ instances }) => {
							asked.length = 0;
							let answer: unknown;
							try {
								answer = instances.describe(instance);
							} catch {
								answer = "thrown";
							}
							return { answer, asked: [...asked] };
						});
					const both = (instance: string, answer: unknown): unknown[] => [
						{ answer, asked: [instance] },
						{ answer, asked: [instance] },
					];
					const { apiKey } = swapped.instances;
					const answers = [known, stranger, apiKey, throwing].map(ask);
					const renamed = { name: "DYTEST renamed", auth: SIGN_IN_AUTH };
					changes.set(known, renamed);
					const changed = ask(known);
					changes.set(known, undefined);
					const removed = ask(known);
					changes.delete(known);
					expect({ answers, changed, removed, decoys: [...decoys] }).toEqual({
						answers: [
							both(known, given.instances.describe(known)),
							both(stranger, undefined),
							both(apiKey, undefined),
							both(throwing, undefined),
						],
						changed: both(known, renamed),
						removed: both(known, undefined),
						decoys: [],
					});
					const early = network();
					const refusedEarly = await early.run(() =>
						runOp(
							{ adminOps: lateOps } as unknown as SiwcHooksRecorder,
							SIWC_CONNECT_KIND,
							stranger,
						),
					);
					expect({
						connect: refusedEarly?.done,
						resolved: [...early.resolved],
						dialed: early.dialed.length,
						decoys,
					}).toEqual({
						connect: { ok: false, code: "INSTANCE_UNKNOWN", notices: [SIWC_NOT_SIWC_LINE] },
						resolved: [],
						dialed: 0,
						decoys: [],
					});
					await composition.close();
					expect({ closed: [...decoys] }).toEqual({ closed: [] });
					const net = network();
					const opened = await net.run(() =>
						runOp({ adminOps: lateOps } as unknown as SiwcHooksRecorder, SIWC_CONNECT_KIND, known),
					);
					expect({
						connect: opened?.done,
						resolved: [...net.resolved],
						dialed: net.dialed.length,
						decoys,
					}).toEqual({
						connect: {
							ok: false,
							code: "SIGN_IN_FAILED",
							notices: ["The sign-in failed. Nothing was kept."],
						},
						resolved: [],
						dialed: 0,
						decoys: [],
					});
				} finally {
					await composition.close();
				}
			} finally {
				if (vi.mocked(composeSiwcCredentials).mock.calls.length === credentialCalls)
					vi.mocked(composeSiwcCredentials).mockReset();
				vi.mocked(composeSiwcCredentials).mockImplementation(credentialsSaved);
			}
		} finally {
			await swapped.close();
		}
	});

	it("migrates the namespace first and refuses a failed migration or build with the one fixed error", async () => {
		listen();
		const seam = await openComposeSeam();
		try {
			await seam.stop();
			const bare = seam.openStore(false);
			try {
				await composeRefused(seam.compose(seam.seamContext({ store: { value: bare } })));
				expect({
					events: [...seam.events],
					kinds: [...seam.holder.kinds.keys()],
					ops: [...seam.adminOps.adminOps.keys()],
					lifecycle: [...seam.lifecycle.calls],
					credentials: vi.mocked(composeSiwcCredentials).mock.calls.length,
				}).toEqual({ events: ["migrate siwc"], kinds: [], ops: [], lifecycle: [], credentials: 0 });
			} finally {
				bare.close();
			}
			await seam.reopen();
			await seam.compose();
			const migrations = seam.events.filter((event) => event.startsWith("migrate "));
			const firstHook = seam.events.findIndex((event) => event.startsWith("register"));
			expect({
				migrations,
				before: seam.events.indexOf("migrated siwc") < firstHook && firstHook !== -1,
			}).toEqual({ migrations: ["migrate siwc"], before: true });
			await seam.stop();
			expect(() => seam.openStore(false).close()).toThrow("Database schema is not recognized");
			seam.openStore(true).close();
		} finally {
			await seam.close();
		}
		clearRecorders();
		const needle = canary("registry");
		let built = 0;
		const failing = await openComposeSeam({
			runtime: (list) => ({
				...list,
				createAiProfileRegistry: () => {
					built++;
					throw new Error(`dytest ${needle}`);
				},
			}),
		});
		try {
			const error = await composeRefused(failing.compose());
			expect({
				built,
				...untouched(failing),
				tables: failing.tables().filter((name) => name.startsWith("siwc_")).length,
				leaked: leaked(failing.surfaces(error), [needle]),
			}).toEqual({
				built: 1,
				...UNTOUCHED,
				events: ["migrate siwc", "migrated siwc"],
				tables: 3,
				brokers: 1,
				leaked: [],
			});
		} finally {
			await failing.close();
		}
		clearRecorders();
		const thrown = canary("migrate");
		const asked: string[] = [];
		const throwing = await openComposeSeam();
		try {
			Object.defineProperty(throwing.store, "migrate", {
				configurable: true,
				writable: true,
				value: (namespace: string): never => {
					asked.push(namespace);
					throw new Error(`dytest ${thrown}`);
				},
			});
			const error = await composeRefused(throwing.compose());
			expect({
				asked,
				...untouched(throwing),
				leaked: leaked(throwing.surfaces(error), [thrown]),
			}).toEqual({ asked: ["siwc"], ...UNTOUCHED, leaked: [] });
		} finally {
			await throwing.close();
		}
	});

	it("migrates, writes once, then registers the kind, the disconnect, the connect, the removal and the hosts in that order", async () => {
		listen();
		const seam = await openComposedHub();
		try {
			const order = (seam: ComposeSeam) => {
				const registration = seam.holder.kinds.get("siwc");
				return {
					events: [...seam.events],
					vault: seam.vaultCalls.map(({ method }) => method),
					holder: [...seam.holder.calls],
					ops: [...seam.adminOps.calls],
					lifecycle: [...seam.lifecycle.calls],
					kind: registration && {
						keys: Reflect.ownKeys(registration).map(String).sort(),
						ownerKind: registration.ownerKind,
						profiles: [...registration.profiles],
					},
				};
			};
			const expected = {
				holder: ["registerCredentialKind siwc"],
				ops: [`registerAdminOp ${DISCONNECT}`, `registerAdminOp ${SIWC_CONNECT_KIND}`],
				lifecycle: ["registerBeforeRemove siwc", "registerInstanceHosts siwc"],
				kind: {
					keys: ["ownerKind", "parse", "profiles", "refreshDueAt", "token"],
					ownerKind: "provider",
					profiles: ["responses-plan-v1"],
				},
			};
			const hooks = [
				"registerCredentialKind",
				"registerAdminOp",
				"registerAdminOp",
				"registerBeforeRemove",
				"registerInstanceHosts",
			];
			expect(order(seam)).toEqual({
				...expected,
				events: ["migrate siwc", "migrated siwc", "write", ...hooks],
				vault: [],
			});
			const { signIn, apiKey } = seam.instances;
			const hostsFor = seam.lifecycle.hosts.get("siwc");
			expect([signIn, apiKey, ulid()].map((instance) => hostsFor?.(instance))).toEqual([
				["auth.openai.com", "api.openai.com"],
				[],
				[],
			]);
			const recording: unknown = vi.mocked(composeSiwcCredentials).mock.calls.at(-1)?.[0];
			expect({
				frozen: typeof recording === "object" && recording !== null && Object.isFrozen(recording),
				keys:
					typeof recording === "object" && recording !== null
						? Reflect.ownKeys(recording).map(String).sort()
						: [],
			}).toEqual({ frozen: true, keys: ["registerAdminOp", "registerCredentialKind"] });
			await seam.grant(signInDeps().sink, { instance: seam.instances.signIn });
			await seam.restart();
			expect(order(seam)).toEqual({
				...expected,
				events: ["migrate siwc", "migrated siwc", "hasCredentialInTransaction", "write", ...hooks],
				vault: ["hasCredentialInTransaction"],
			});
		} finally {
			await seam.close();
		}
		const swapped = await openComposeSeam();
		try {
			const late: string[] = [];
			let migrated = false;
			const store = swapped.store;
			const migrate = store.migrate;
			Object.defineProperty(store, "migrate", {
				configurable: true,
				writable: true,
				value: (namespace: string) => {
					migrated = true;
					swapped.adminOps.registerAdminOp = (kind: string): void => {
						late.push(`registerAdminOp ${kind}`);
					};
					swapped.holder.registerCredentialKind = (kind: string): void => {
						late.push(`registerCredentialKind ${kind}`);
					};
					return Reflect.apply(migrate, store, [namespace]);
				},
			});
			await swapped.compose();
			const connect = `registerAdminOp ${SIWC_CONNECT_KIND}`;
			expect({
				kinds: [...swapped.holder.calls],
				ops: swapped.adminOps.calls.filter((call) => call !== connect),
				late: late.filter((call) => call !== connect),
				migrated,
			}).toEqual({
				kinds: ["registerCredentialKind siwc"],
				ops: [`registerAdminOp ${DISCONNECT}`],
				late: [],
				migrated: true,
			});
		} finally {
			await swapped.close();
		}
	});

	it("refuses a second composition over the same store before any work", async () => {
		listen();
		const seam = await openComposedHub();
		try {
			const before = {
				holder: [...seam.holder.calls],
				ops: [...seam.adminOps.calls],
				credentials: vi.mocked(composeSiwcCredentials).mock.calls.length,
			};
			for (const first of ["open", "closed"] as const) {
				if (first === "closed") await seam.composition.close();
				seam.events.length = 0;
				await composeRefused(seam.adapted.compose(seam.seamContext()));
				const again = compose.default(seam.runtime);
				await composeRefused(again.compose(seam.seamContext()));
				const { ports, hooks } = seam.ports();
				await composeRefused(compose.composeSiwc(ports, hooks));
				expect({
					first,
					events: [...seam.events],
					holder: [...seam.holder.calls],
					ops: [...seam.adminOps.calls],
					credentials: vi.mocked(composeSiwcCredentials).mock.calls.length,
					again: [...(again.credentialKinds as SeamKindRegistry).calls],
				}).toEqual({ first, ...before, events: [], again: [] });
			}
		} finally {
			await seam.close();
		}
		for (const at of ["registry", "kind", "connect"] as const) {
			const fails = (): never => {
				throw new Error(`dytest ${at}`);
			};
			const broken = await openComposeSeam({
				runtime: (list) => (at === "registry" ? { ...list, createAiProfileRegistry: fails } : list),
			});
			try {
				if (at === "kind") broken.holder.registerCredentialKind = fails;
				const register = broken.adminOps.registerAdminOp;
				broken.adminOps.registerAdminOp = function (
					this: unknown,
					kind: string,
					handler: AdminOpHandler,
				): void {
					if (at === "connect" && kind === SIWC_CONNECT_KIND) fails();
					Reflect.apply(register, this, [kind, handler]);
				};
				await composeRefused(broken.compose());
				const migrated = broken.events.includes("migrated siwc");
				const credentials = vi.mocked(composeSiwcCredentials).mock.calls.length;
				broken.events.length = 0;
				const fresh = compose.default(seamRuntime(seamKindRegistry(broken.events)));
				const ops = hooksRecorder(broken.events);
				await composeRefused(fresh.compose(broken.seamContext({ adminOps: { value: ops } })));
				expect({
					at,
					migrated,
					events: [...broken.events],
					holder: [...(fresh.credentialKinds as SeamKindRegistry).calls],
					ops: [...ops.calls],
					credentials: vi.mocked(composeSiwcCredentials).mock.calls.length - credentials,
				}).toEqual({ at, migrated: true, events: [], holder: [], ops: [], credentials: 0 });
			} finally {
				await broken.close();
			}
		}
		const unmarked = await openComposeSeam();
		try {
			await composeRefused(unmarked.compose(unmarked.seamContext({ lifecycle: { value: {} } })));
			const outcome = await unmarked.compose().then(
				() => "composed",
				(error: unknown) => (error instanceof Error ? error.message : "thrown"),
			);
			expect({ outcome, holder: [...unmarked.holder.calls] }).toEqual({
				outcome: "composed",
				holder: ["registerCredentialKind siwc"],
			});
		} finally {
			await unmarked.close();
		}
		const { createHook } = await import("node:async_hooks");
		const { getCallSites } = await import("node:util");
		const sqlite = createRequire(new URL("../../hub/src/index.ts", import.meta.url))(
			"better-sqlite3-multiple-ciphers",
		) as { readonly prototype: object };
		const failed = await openComposeSeam();
		try {
			const facade = Object.freeze({
				wallMs: () => failed.clock.wallMs(),
				monotonicMs: () => failed.clock.monotonicMs(),
				after: (ms: number, signal?: AbortSignal) => failed.clock.after(ms, signal),
			});
			await failed.stop();
			const bare = failed.openStore(false);
			const saved: [object, string | symbol, PropertyDescriptor][] = [];
			const retried: string[] = [];
			let retrying = false;
			let hook: ReturnType<typeof createHook> | undefined;
			try {
				const over = (): HubCompositionContext =>
					failed.seamContext({ store: { value: bare }, clock: { value: facade } });
				for (
					let at: object | null = Object.getPrototypeOf(bare);
					at !== null && at !== Object.prototype;
					at = Object.getPrototypeOf(at)
				)
					for (const name of Reflect.ownKeys(at)) {
						const descriptor = Object.getOwnPropertyDescriptor(at, name);
						const method: unknown = descriptor?.value;
						if (name === "constructor" || descriptor === undefined || typeof method !== "function")
							continue;
						saved.push([at, name, descriptor]);
						Object.defineProperty(at, name, {
							...descriptor,
							value: function (this: unknown, ...args: unknown[]): unknown {
								if (retrying && this === bare) retried.push(String(name));
								return Reflect.apply(method, this, args);
							},
						});
					}
				const bareWaits = failed.clock.waits.length;
				const barePending = failed.clock.pending();
				await composeRefused(failed.compose(over()));
				const first = [...failed.events];
				const calls: string[] = [];
				const wrapped: (string | symbol)[] = [];
				for (
					let at: object | null = Object.getPrototypeOf(bare);
					at !== null && at !== Object.prototype;
					at = Object.getPrototypeOf(at)
				)
					for (const name of Reflect.ownKeys(at)) {
						const method: unknown = Object.getOwnPropertyDescriptor(at, name)?.value;
						if (name === "constructor" || wrapped.includes(name) || typeof method !== "function")
							continue;
						wrapped.push(name);
						Object.defineProperty(bare, name, {
							configurable: true,
							writable: true,
							value: (...args: unknown[]) => {
								calls.push(String(name));
								return Reflect.apply(method, bare, args);
							},
						});
					}
				const database: string[] = [];
				const databaseMethods: string[] = [];
				for (const name of Reflect.ownKeys(sqlite.prototype)) {
					const descriptor = Object.getOwnPropertyDescriptor(sqlite.prototype, name);
					const method: unknown = descriptor?.value;
					if (name === "constructor" || descriptor === undefined || typeof method !== "function")
						continue;
					databaseMethods.push(String(name));
					saved.push([sqlite.prototype, name, descriptor]);
					Object.defineProperty(sqlite.prototype, name, {
						...descriptor,
						value: function (this: unknown, ...args: unknown[]): unknown {
							if (retrying) database.push(String(name));
							return Reflect.apply(method, this, args);
						},
					});
				}
				for (const name of ["prepare", "pragma", "transaction", "exec"])
					if (!databaseMethods.includes(name)) throw new Error(`dytest: no database ${name}`);
				const wal = (): number => {
					try {
						return statSync(`${failed.filename}-wal`).size;
					} catch {
						return -1;
					}
				};
				const slash = (name: string): string => name.replaceAll("\\", "/");
				const runner = (name: string): boolean =>
					slash(name).includes("/node_modules/vitest/") ||
					slash(name).includes("/node_modules/@vitest/");
				const probe = { sites: () => getCallSites(200) };
				const calibrating = vi.spyOn(probe, "sites");
				let calibration: ReturnType<typeof getCallSites> = [];
				try {
					calibration = probe.sites();
				} finally {
					calibrating.mockRestore();
				}
				const body = calibration.findIndex(
					(site, at) => at > 0 && site.scriptName === calibration[0]?.scriptName,
				);
				const wrapper = calibration.slice(1, Math.max(body, 1)).map((site) => site.scriptName);
				const wrapperFiles = new Set(wrapper);
				let own = false;
				const inits: string[] = [];
				const counted = new Set([
					"Timeout",
					"Immediate",
					"TCPWRAP",
					"TCPCONNECTWRAP",
					"TLSWRAP",
					"PIPEWRAP",
					"PIPECONNECTWRAP",
					"TCPSERVERWRAP",
					"PIPESERVERWRAP",
					"UDPWRAP",
					"UDPSENDWRAP",
					"DNSCHANNEL",
					"GETADDRINFOREQWRAP",
					"GETNAMEINFOREQWRAP",
					"QUERYWRAP",
					"HTTPCLIENTREQUEST",
				]);
				hook = createHook({
					init(_id, type) {
						if (own || !counted.has(type)) return;
						try {
							const sites = getCallSites(200);
							let at = 0;
							while (at < sites.length && sites[at]?.scriptName !== "node:internal/async_hooks")
								at++;
							while (at < sites.length && sites[at]?.scriptName === "node:internal/async_hooks")
								at++;
							const judged = sites.slice(at).find((site) => !site.scriptName.startsWith("node:"));
							if (
								judged !== undefined &&
								runner(judged.scriptName) &&
								!slash(judged.scriptName).includes("/node_modules/@vitest/spy/") &&
								!wrapperFiles.has(judged.scriptName)
							)
								return;
							inits.push(
								`${type} ${judged === undefined ? "with no frame" : `${judged.scriptName}:${judged.lineNumber}`}`,
							);
						} catch {
							inits.push(`${type} unread`);
						}
					},
				});
				const sockets = (): number =>
					process.getActiveResourcesInfo().filter((name) => name === "TCPSocketWrap").length;
				const quiet = async (label: string): Promise<number> => {
					const began = performance.now();
					while (performance.now() - began < 5_000) {
						if (sockets() === 0) {
							own = true;
							const soon = new Promise((resolve) => setImmediate(resolve));
							own = false;
							await soon;
							own = true;
							const later = new Promise((resolve) => setTimeout(resolve, 0));
							own = false;
							await later;
							if (sockets() === 0) return 0;
						} else {
							own = true;
							const turn = new Promise((resolve) => setTimeout(resolve, 2));
							own = false;
							await turn;
						}
					}
					const left = sockets();
					expect({ drained: label, sockets: left }).toEqual({ drained: label, sockets: 0 });
					return left;
				};
				own = true;
				const bareSoon = new Promise((resolve) => setImmediate(resolve));
				own = false;
				await bareSoon;
				own = true;
				const bareLater = new Promise((resolve) => setTimeout(resolve, 0));
				own = false;
				await bareLater;
				const firstClock = [
					failed.clock.waits.length - bareWaits,
					failed.clock.pending() - barePending,
				];
				const drained = await quiet("the retry");
				const walBefore = wal();
				const waits = failed.clock.waits.length;
				const pending = failed.clock.pending();
				hook.enable();
				retrying = true;
				try {
					await composeRefused(failed.compose(over()));
				} finally {
					for (const name of wrapped) Reflect.deleteProperty(bare, name);
				}
				own = true;
				const soon = new Promise((resolve) => setImmediate(resolve));
				own = false;
				await soon;
				own = true;
				const later = new Promise((resolve) => setTimeout(resolve, 0));
				own = false;
				await later;
				retrying = false;
				hook.disable();
				const clock = [failed.clock.waits.length - waits, failed.clock.pending() - pending];
				const walAfter = wal();
				let direct: unknown;
				try {
					direct = Number(
						bare.read((db) => db.get<{ one: number | bigint }>("SELECT 1 AS one"))?.one,
					);
				} catch {
					direct = "threw";
				}
				expect({
					first,
					retry: [...failed.events],
					calls,
					counted: ["checkpoint", "close", "migrate", "read", "write"].filter((name) =>
						wrapped.includes(name),
					),
					retried,
					levels: ["checkpoint", "close", "migrate", "read", "write"].filter((name) =>
						saved.some(([, key]) => key === name),
					),
					direct,
					kinds: [...failed.holder.kinds.keys()],
					ops: [...failed.adminOps.adminOps.keys()],
					wal: [walBefore > 0, walAfter === walBefore],
					database,
					clock,
					firstClock,
					drained,
					calibrated: wrapper.length > 0 && wrapper.every(runner),
					inits,
				}).toEqual({
					first: ["migrate siwc"],
					retry: [],
					calls: [],
					counted: ["checkpoint", "close", "migrate", "read", "write"],
					retried: [],
					levels: ["checkpoint", "close", "migrate", "read", "write"],
					direct: 1,
					kinds: [],
					ops: [],
					wal: [true, true],
					database: [],
					clock: [0, 0],
					firstClock: [0, 0],
					drained: 0,
					calibrated: true,
					inits: [],
				});
			} finally {
				retrying = false;
				hook?.disable();
				for (const [at, name, descriptor] of saved) Object.defineProperty(at, name, descriptor);
				bare.close();
			}
		} finally {
			await failed.close();
		}
	});

	it("fails closed when a registration throws part way", async () => {
		listen();
		const seam = await openComposedHub();
		try {
			const instance = seam.instances.signIn;
			const signed = await seam.grant(signInDeps().sink, { instance });
			const secrets = [signed.accessToken, signed.refreshToken ?? signed.accessToken, signed.hint];
			const front = await seam.authFront();
			const sent = front.requests.length;
			const tried: string[] = [];
			const throwsAt = (kind: string, text: string): SiwcHooksRecorder => {
				const recorder = hooksRecorder(seam.events);
				const register = recorder.registerAdminOp;
				recorder.registerAdminOp = function (
					this: unknown,
					name: string,
					handler: AdminOpHandler,
				): void {
					tried.push(name);
					if (name === kind) throw new Error(text);
					Reflect.apply(register, this, [name, handler]);
				};
				return recorder;
			};
			const notRun = {
				ok: false,
				code: "DISCONNECT_FAILED",
				notices: [SIWC_DISCONNECT_LINES.notRun],
			};
			const unavailable = ["UNAVAILABLE", 503];
			const ended = ["credentials close", "credentials settled"];
			const expected = {
				k1: {
					fails: "siwc",
					tried: ["siwc"],
					made: { credentials: 1, signIns: 0 },
					closes: ended,
					kinds: [],
					ops: [],
					token: "unregistered",
					disconnect: undefined,
				},
				k2: {
					fails: DISCONNECT,
					tried: ["siwc", DISCONNECT],
					made: { credentials: 1, signIns: 0 },
					closes: ended,
					kinds: ["siwc"],
					ops: [],
					token: unavailable,
					disconnect: undefined,
				},
				"sign-in": {
					fails: "the sign-in's factory",
					tried: ["siwc", DISCONNECT],
					made: { credentials: 1, signIns: 1 },
					closes: ended,
					kinds: ["siwc"],
					ops: [DISCONNECT],
					token: unavailable,
					disconnect: notRun,
				},
				k3: {
					fails: SIWC_CONNECT_KIND,
					tried: ["siwc", DISCONNECT, SIWC_CONNECT_KIND],
					made: { credentials: 1, signIns: 1 },
					closes: ["sign-in close", "credentials close", "sign-in settled", "credentials settled"],
					kinds: ["siwc"],
					ops: [DISCONNECT],
					token: unavailable,
					disconnect: notRun,
				},
				k4: {
					fails: "the instance hosts siwc",
					tried: ["siwc", DISCONNECT, SIWC_CONNECT_KIND, "the instance hosts siwc"],
					made: { credentials: 1, signIns: 1 },
					closes: ["sign-in close", "credentials close", "sign-in settled", "credentials settled"],
					kinds: ["siwc"],
					ops: [DISCONNECT, SIWC_CONNECT_KIND],
					token: unavailable,
					disconnect: notRun,
				},
			};
			for (const at of ["k1", "k2", "sign-in", "k3", "k4"] as const) {
				const needle = canary(at);
				const both = at === "k3" || at === "k4";
				const ops = throwsAt(expected[at].fails, `dytest ${needle}`);
				await seam.stop();
				await seam.reopen({ hooks: { adminOps: ops } });
				const register = seam.holder.registerCredentialKind;
				seam.holder.registerCredentialKind = function (
					this: unknown,
					kind: string,
					registration: CredentialKindRegistration,
				): void {
					tried.push(kind);
					if (kind === expected[at].fails) throw new Error(`dytest ${needle}`);
					Reflect.apply(register, this, [kind, registration]);
				};
				const registerHosts = seam.lifecycle.registerInstanceHosts;
				seam.lifecycle.registerInstanceHosts = (kind, hostsFor) => {
					tried.push(`the instance hosts ${kind}`);
					if (at === "k4") throw new Error(`dytest ${needle}`);
					return registerHosts(kind, hostsFor);
				};
				const signIns = vi.mocked(createSiwcSignIn).mock.results.length;
				const credentialCalls = vi.mocked(composeSiwcCredentials).mock.calls.length;
				const signInSaved = vi.mocked(createSiwcSignIn).getMockImplementation();
				const credentialsSaved = vi.mocked(composeSiwcCredentials).getMockImplementation();
				if (signInSaved === undefined || credentialsSaved === undefined)
					throw new Error("dytest: no recorders");
				const closes: string[] = [];
				vi.mocked(composeSiwcCredentials).mockImplementation((hooks, deps) => {
					const made = credentialsSaved(hooks, deps);
					return Object.freeze({
						...made,
						close: async () => {
							closes.push("credentials close");
							await made.close();
						},
						settled: async () => {
							await made.settled();
							await new Promise((resolve) => setImmediate(resolve));
							closes.push("credentials settled");
						},
					});
				});
				vi.mocked(createSiwcSignIn).mockImplementation((deps) => {
					if (at === "sign-in") throw new Error(`dytest ${needle}`);
					const made = signInSaved(deps);
					return Object.freeze({
						...made,
						close: () => {
							closes.push("sign-in close");
							made.close();
						},
						settled: async () => {
							await made.settled();
							closes.push("sign-in settled");
						},
					});
				});
				tried.length = 0;
				try {
					let error: Error;
					try {
						error = await composeRefused(seam.compose());
					} finally {
						seam.holder.registerCredentialKind = register;
					}
					expect({
						at,
						tried: [...tried],
						made: {
							credentials: vi.mocked(composeSiwcCredentials).mock.calls.length - credentialCalls,
							signIns: vi.mocked(createSiwcSignIn).mock.results.length - signIns,
						},
						closes,
					}).toEqual({
						at,
						tried: expected[at].tried,
						made: expected[at].made,
						closes: expected[at].closes,
					});
					expect({
						at,
						kinds: [...seam.holder.kinds.keys()],
						ops: [...ops.adminOps.keys()],
						lifecycle: [...seam.lifecycle.calls],
					}).toEqual({
						at,
						kinds: expected[at].kinds,
						ops: expected[at].ops,
						lifecycle: at === "k4" ? ["registerBeforeRemove siwc"] : [],
					});
					const net = network();
					let used = 0;
					const registration = seam.holder.kinds.get("siwc");
					const token: unknown =
						registration === undefined
							? "unregistered"
							: await net
									.run(() =>
										registration.token(
											signed.reference,
											planBinding(instance),
											new AbortController().signal,
											async () => {
												used++;
												return "dytest used";
											},
										),
									)
									.then(
										() => "used",
										(reason: unknown) => reason,
									);
					expect({
						at,
						token: token instanceof CredentialRefusal ? [token.code, token.status] : token,
						used,
						reads: seam.vaultCalls.filter(
							({ method }) => method === "withCredential" || method === "withRevocableCredential",
						).length,
					}).toEqual({ at, token: expected[at].token, used: 0, reads: 0 });
					const disconnect = await net.run(() => runOp(ops, DISCONNECT, instance));
					expect({
						at,
						disconnect: disconnect?.done,
						sent: front.requests.length - sent,
						resolved: [...net.resolved],
						dialed: net.dialed.length,
						leaked: leaked(seam.surfaces(error, token, disconnect), [needle, ...secrets]),
					}).toEqual({
						at,
						disconnect: expected[at].disconnect,
						sent: 0,
						resolved: [],
						dialed: 0,
						leaked: [],
					});
					if (both) {
						const made = vi.mocked(createSiwcSignIn).mock.results.length - signIns;
						const started: unknown = await signInMade()
							.start(
								{ op: ulid(), instance, actor: { kind: "cli", id: null } },
								{ signal: AbortSignal.abort() },
							)
							.then(
								() => "started",
								(reason: unknown) => reason,
							);
						expect({
							made,
							started:
								started instanceof SiwcSignInError
									? [started.code, (started.facts as { detail?: unknown }).detail]
									: started,
						}).toEqual({ made: 1, started: ["SIGN_IN_FAILED", "closed"] });
					}
				} finally {
					vi.mocked(composeSiwcCredentials).mockImplementation(credentialsSaved);
					vi.mocked(createSiwcSignIn).mockImplementation(signInSaved);
				}
			}
			const needle = canary("start");
			await seam.stop();
			await seam.reopen();
			const counted = Object.getOwnPropertyDescriptor(seam.vault, "hasCredentialInTransaction");
			const credentialCalls = vi.mocked(composeSiwcCredentials).mock.calls.length;
			let asked = 0;
			Object.defineProperty(seam.vault, "hasCredentialInTransaction", {
				configurable: true,
				writable: true,
				value: () => {
					asked++;
					throw new Error(`dytest ${needle}`);
				},
			});
			let failed: Error;
			try {
				failed = await composeRefused(seam.compose());
			} finally {
				if (counted !== undefined)
					Object.defineProperty(seam.vault, "hasCredentialInTransaction", counted);
			}
			expect({
				made: vi.mocked(composeSiwcCredentials).mock.calls.length - credentialCalls,
				asked,
				kinds: [...seam.holder.kinds.keys()],
				ops: [...seam.adminOps.adminOps.keys()],
				lifecycle: [...seam.lifecycle.calls],
				registered: seam.events.filter((event) => event.startsWith("register")),
				leaked: leaked(seam.surfaces(failed), [needle, ...secrets]),
			}).toEqual({
				made: 1,
				asked: 1,
				kinds: [],
				ops: [],
				lifecycle: [],
				registered: [],
				leaked: [],
			});
		} finally {
			await seam.close();
		}
	});

	it("sends nothing and leaves no wait at start-up", async () => {
		listen();
		const ids = { restored: ulid(), due: ulid(), reauth: ulid(), declined: ulid() };
		const table = new Map(
			Object.values(ids).map((id) => [
				id,
				Object.freeze({ name: "DYTEST plan", auth: SIGN_IN_AUTH }),
			]),
		);
		const seam = await openComposeSeam({ lookup: (instance) => table.get(instance) });
		let keptAfterClose = (): string[] => ["unread"];
		try {
			const facade = Object.freeze({
				wallMs: () => seam.clock.wallMs(),
				monotonicMs: () => seam.clock.monotonicMs(),
				after: (ms: number, signal?: AbortSignal) => seam.clock.after(ms, signal),
			});
			const front = await seam.authFront();
			const { createHook } = await import("node:async_hooks");
			const { getCallSites } = await import("node:util");
			const slash = (name: string): string => name.replaceAll("\\", "/");
			const runner = (name: string): boolean =>
				slash(name).includes("/node_modules/vitest/") ||
				slash(name).includes("/node_modules/@vitest/");
			const probe = { sites: () => getCallSites(200) };
			const calibrating = vi.spyOn(probe, "sites");
			let calibration: ReturnType<typeof getCallSites> = [];
			try {
				calibration = probe.sites();
			} finally {
				calibrating.mockRestore();
			}
			const body = calibration.findIndex(
				(site, at) => at > 0 && site.scriptName === calibration[0]?.scriptName,
			);
			const wrapper = calibration.slice(1, Math.max(body, 1)).map((site) => site.scriptName);
			const wrapperFiles = new Set(wrapper);
			let own = false;
			const inits: string[] = [];
			const counted = new Set([
				"Timeout",
				"Immediate",
				"TCPWRAP",
				"TCPCONNECTWRAP",
				"TLSWRAP",
				"PIPEWRAP",
				"PIPECONNECTWRAP",
				"TCPSERVERWRAP",
				"PIPESERVERWRAP",
				"UDPWRAP",
				"UDPSENDWRAP",
				"DNSCHANNEL",
				"GETADDRINFOREQWRAP",
				"GETNAMEINFOREQWRAP",
				"QUERYWRAP",
				"HTTPCLIENTREQUEST",
			]);
			const hook = createHook({
				init(_id, type) {
					if (own || !counted.has(type)) return;
					try {
						const sites = getCallSites(200);
						let at = 0;
						while (at < sites.length && sites[at]?.scriptName !== "node:internal/async_hooks") at++;
						while (at < sites.length && sites[at]?.scriptName === "node:internal/async_hooks") at++;
						const judged = sites.slice(at).find((site) => !site.scriptName.startsWith("node:"));
						if (
							judged !== undefined &&
							runner(judged.scriptName) &&
							!slash(judged.scriptName).includes("/node_modules/@vitest/spy/") &&
							!wrapperFiles.has(judged.scriptName)
						)
							return;
						inits.push(
							`${type} ${judged === undefined ? "with no frame" : `${judged.scriptName}:${judged.lineNumber}`}`,
						);
					} catch {
						inits.push(`${type} unread`);
					}
				},
			});
			const sockets = (): number =>
				process.getActiveResourcesInfo().filter((name) => name === "TCPSocketWrap").length;
			const quiet = async (label: string): Promise<number> => {
				const began = performance.now();
				while (performance.now() - began < 5_000) {
					if (sockets() === 0) {
						own = true;
						const soon = new Promise((resolve) => setImmediate(resolve));
						own = false;
						await soon;
						own = true;
						const later = new Promise((resolve) => setTimeout(resolve, 0));
						own = false;
						await later;
						if (sockets() === 0) return 0;
					} else {
						own = true;
						const turn = new Promise((resolve) => setTimeout(resolve, 2));
						own = false;
						await turn;
					}
				}
				const left = sockets();
				expect({ drained: label, sockets: left }).toEqual({ drained: label, sockets: 0 });
				return left;
			};
			const described = (of: object): unknown[][] =>
				Reflect.ownKeys(of).map((key) => {
					const descriptor = Reflect.getOwnPropertyDescriptor(of, key);
					return [
						key,
						descriptor?.value,
						descriptor?.get,
						descriptor?.set,
						descriptor?.writable,
						descriptor?.enumerable,
						descriptor?.configurable,
					];
				});
			type Taken = { readonly name: string; readonly of: object; readonly entries: unknown[][] };
			const snapshot = (context: HubCompositionContext): Taken[] => {
				const objects: [string, unknown][] = [
					...CONTEXT_KEYS.map((key): [string, unknown] => [key, Reflect.get(context, key)]),
					["the fixture clock", seam.clock],
					["its time", seam.clock.time],
				];
				const taken: Taken[] = [];
				for (const [name, of] of objects)
					if ((typeof of === "object" && of !== null) || typeof of === "function")
						taken.push({ name, of, entries: described(of) });
				return taken;
			};
			const changed = (taken: readonly Taken[]): string[] =>
				taken
					.filter(({ of, entries }) => {
						const now = described(of);
						return (
							now.length !== entries.length ||
							now.some((entry, at) =>
								entry.some((part, index) => !Object.is(part, entries[at]?.[index])),
							)
						);
					})
					.map(({ name }) => name);
			const kept = (): Taken[] =>
				snapshot(seam.seamContext({ clock: { value: facade } })).filter(({ name }) =>
					["audit", "clock", "egressPolicy", "vault", "lookup"].includes(name),
				);
			const drained: number[] = [];
			const timers: number[] = [];
			const windows: Record<string, unknown>[] = [];
			const windowed = async (
				name: string,
				restart: { readonly restore?: boolean } | undefined,
				spied: boolean,
			): Promise<void> => {
				drained.push(await quiet(name));
				const waits = seam.clock.waits.length;
				const pending = seam.clock.pending();
				const sent = front.requests.length;
				const net = network();
				const spies = spied
					? [
							vi.spyOn(globalThis, "setTimeout"),
							vi.spyOn(globalThis, "setInterval"),
							vi.spyOn(globalThis, "setImmediate"),
						]
					: [];
				let taken: Taken[] = [];
				let held: Taken[] = [];
				hook.enable();
				try {
					await net.run(async () => {
						const composition = await (async () => {
							try {
								if (restart !== undefined) {
									held = kept();
									await seam.stop();
									await seam.reopen(restart);
								}
								const context = seam.seamContext({ clock: { value: facade } });
								taken = snapshot(context);
								return await seam.compose(context);
							} finally {
								for (const spy of spies) {
									timers.push(spy.mock.calls.length);
									spy.mockRestore();
								}
							}
						})();
						await composition.settled();
						own = true;
						const soon = new Promise((resolve) => setImmediate(resolve));
						own = false;
						await soon;
						own = true;
						const later = new Promise((resolve) => setTimeout(resolve, 0));
						own = false;
						await later;
					});
				} finally {
					hook.disable();
				}
				windows.push({
					window: name,
					waits: seam.clock.waits.length - waits,
					pending: seam.clock.pending() - pending,
					sent: front.requests.length - sent,
					resolved: [...net.resolved],
					dialed: net.dialed.length,
					changed: changed(taken),
					kept: changed(held),
					inits: inits.splice(0),
				});
			};
			const heard = new Map(
				process.eventNames().map((event) => [event, [...process.listeners(event)]]),
			);
			await windowed("the first composition", undefined, false);
			await seam.grant(signInDeps().sink, { instance: ids.restored });
			await windowed("the first restart", { restore: true }, false);
			await seam.grant(signInDeps().sink, { instance: ids.due, expiresIn: 60 });
			await seam.grant(signInDeps().sink, { instance: ids.reauth });
			seam.state(ids.reauth, { signIn: "reauth-required" });
			await seam.grant(signInDeps().sink, { instance: ids.declined, tokens: false });
			seam.clock.advance(30_000);
			await windowed("the second restart", {}, true);
			const events = process.eventNames();
			const unheard = [
				...events.filter((event) => {
					const before = heard.get(event);
					const now = process.listeners(event);
					return (
						before === undefined ||
						before.length !== now.length ||
						now.some((listener, at) => !Object.is(listener, before[at]))
					);
				}),
				...[...heard.keys()].filter((event) => !events.includes(event)),
			].map(String);
			const row = (id: string) => {
				const saved = seam.row(id);
				return saved && { signIn: saved.signIn, notice: saved.notice };
			};
			const quietWindow = (label: string) => ({
				window: label,
				waits: 0,
				pending: 0,
				sent: 0,
				resolved: [],
				dialed: 0,
				changed: [],
				kept: [],
				inits: [],
			});
			expect({
				rows: Object.values(ids).map(row),
				windows,
				pending: seam.clock.pending(),
				timers,
				drained,
				calibrated: wrapper.length > 0 && wrapper.every(runner),
				unheard,
			}).toEqual({
				rows: [
					{ signIn: "signed-out", notice: "restored" },
					{ signIn: "signed-in", notice: null },
					{ signIn: "reauth-required", notice: null },
					{ signIn: "declined", notice: null },
				],
				windows: [
					quietWindow("the first composition"),
					quietWindow("the first restart"),
					quietWindow("the second restart"),
				],
				pending: 0,
				timers: [0, 0, 0],
				drained: [0, 0, 0],
				calibrated: true,
				unheard: [],
			});
			const last = kept();
			keptAfterClose = () => changed(last);
		} finally {
			await seam.close();
		}
		expect({ closed: keptAfterClose() }).toEqual({ closed: [] });
		// compose.ts reaches nothing new: its text is parsed here and held to the sets below.
		{
			const { readFileSync } = await import("node:fs");
			type Ast = { readonly type: string; readonly [key: string]: unknown };
			type Parse = (
				filename: string,
				source: string,
				options: { readonly lang: "ts"; readonly sourceType: "module" },
			) => { readonly program: unknown; readonly errors: readonly { readonly message: string }[] };
			type Binding = {
				readonly kind: string;
				readonly alias: string | null;
				readonly value: boolean;
			};
			type Scope = { readonly parent: Scope | undefined; readonly vars: Map<string, Binding> };
			type Frame = { readonly node: Ast; readonly key: string; readonly index: number };
			type Context = { readonly type: boolean; readonly thisBound: boolean };
			type Facts = {
				readonly imports: string[];
				readonly forbidden: string[];
				readonly free: Set<string>;
				topThis: number;
				readonly pairs: Set<string>;
				readonly banned: string[];
				readonly literals: Set<string>;
				readonly aliases: Map<number, string>;
			};
			const IMPORTS: readonly string[] = [
				"import type ../../../packages/protocol-siwc/src/siwc-state.ts {SiwcState>SiwcState:type}",
				"import type ./auth-host.ts {SiwcAuthBase>SiwcAuthBase:type}",
				"import type ../../hub/src/index.ts {AdminOpHandler>AdminOpHandler:type,AdminOpRegistry>AdminOpRegistry:type,AiProfileRegistry>AiProfileRegistry:type,AuditChain>AuditChain:type,CredentialVault>CredentialVault:type,HubComposition>HubComposition:type,HubCompositionAdapter>HubCompositionAdapter:type,HubCompositionContext>HubCompositionContext:type,HubCompositionPlugin>HubCompositionPlugin:type,HubCompositionRuntime>HubCompositionRuntime:type,HubStateAsk>HubStateAsk:type,HubStore>HubStore:type,InstanceLifecycleRegistrar>InstanceLifecycleRegistrar:type,ProviderHttpBroker>ProviderHttpBroker:type,TimerClock>TimerClock:type}",
				"import value ./broker.ts {SIWC_OUTAGES>SIWC_OUTAGES:value,SiwcAudit>SiwcAudit:type,SiwcBroker>SiwcBroker:type,SiwcBrokerHub>SiwcBrokerHub:type,SiwcPlanBroker>SiwcPlanBroker:type,createSiwcBroker>createSiwcBroker:value}",
				"import value ./credential.ts {SiwcCredentialDeps>SiwcCredentialDeps:type,SiwcCredentialHooks>SiwcCredentialHooks:type,SiwcCredentials>SiwcCredentials:type,SiwcKindRegistration>SiwcKindRegistration:type,SiwcVaultPort>SiwcVaultPort:type,composeSiwcCredentials>composeSiwcCredentials:value}",
				"import value ./instance-gate.ts {SiwcInstanceInfo>SiwcInstanceInfo:type,SiwcInstances>SiwcInstances:type,createSiwcInstanceGate>createSiwcInstanceGate:value}",
				"import value ./registration.ts {siwcNamespace>siwcNamespace:value}",
				"import value ./removal.ts {siwcBeforeRemove>siwcBeforeRemove:value}",
				"import value ./signin-window.ts {SiwcSignInWindow>SiwcSignInWindow:type,SiwcWindowHub>SiwcWindowHub:type,siwcSignInWindow>siwcSignInWindow:value}",
				"import value ./signin.ts {SiwcSignIn>SiwcSignIn:type,createSiwcSignIn>createSiwcSignIn:value,registerSiwcSignIn>registerSiwcSignIn:value}",
				"import value ./state.ts {readSiwcState>readSiwcState:value,siwcHostsFor>siwcHostsFor:value}",
				"import value node:util/types {isProxy>isProxy:value}",
			];
			const FREE: ReadonlySet<string> = new Set([
				"Array",
				"Error",
				"Object",
				"Reflect",
				"String",
				"Symbol",
				"TypeError",
				"WeakSet",
				"undefined",
			]);
			const USES: ReadonlySet<string> = new Set([
				"Array member:isArray",
				"Array.isArray call",
				"Error new",
				"Object member:assign",
				"Object member:create",
				"Object member:freeze",
				"Object member:getOwnPropertyDescriptor",
				"Object member:getPrototypeOf",
				"Object member:hasOwn",
				"Object member:isFrozen",
				"Object member:prototype",
				"Object.assign call",
				"Object.create call",
				"Object.freeze call",
				"Object.getOwnPropertyDescriptor call",
				"Object.getPrototypeOf call",
				"Object.hasOwn call",
				"Object.isFrozen call",
				"Object.prototype binary:===",
				"Reflect member:apply",
				"Reflect member:get",
				"Reflect member:ownKeys",
				"Reflect.apply call",
				"Reflect.get call",
				"Reflect.ownKeys call",
				"SIWC_OUTAGES member:includes",
				"SIWC_OUTAGES.includes call",
				"String call",
				"Symbol member:for",
				"Symbol.for call",
				"TypeError new",
				"WeakSet new",
				"composeSiwcCredentials call",
				"createSiwcBroker call",
				"createSiwcInstanceGate call",
				"createSiwcSignIn call",
				"isProxy call",
				"readSiwcState call",
				"registerSiwcSignIn call",
				"siwcBeforeRemove call",
				"siwcHostsFor call",
				"siwcNamespace call",
				"siwcSignInWindow call",
			]);
			const GLOBALS: ReadonlySet<string> = new Set([
				"AbortController",
				"AbortSignal",
				"AggregateError",
				"Array",
				"ArrayBuffer",
				"AsyncDisposableStack",
				"Atomics",
				"BigInt",
				"BigInt64Array",
				"BigUint64Array",
				"Blob",
				"Boolean",
				"BroadcastChannel",
				"Buffer",
				"ByteLengthQueuingStrategy",
				"CloseEvent",
				"CompressionStream",
				"CountQueuingStrategy",
				"Crypto",
				"CryptoKey",
				"CustomEvent",
				"DOMException",
				"DataView",
				"Date",
				"DecompressionStream",
				"DisposableStack",
				"Error",
				"ErrorEvent",
				"EvalError",
				"Event",
				"EventTarget",
				"File",
				"FinalizationRegistry",
				"Float16Array",
				"Float32Array",
				"Float64Array",
				"FormData",
				"Function",
				"Headers",
				"Infinity",
				"Int16Array",
				"Int32Array",
				"Int8Array",
				"Intl",
				"Iterator",
				"JSON",
				"Map",
				"Math",
				"MessageChannel",
				"MessageEvent",
				"MessagePort",
				"NaN",
				"Navigator",
				"Number",
				"Object",
				"Performance",
				"PerformanceEntry",
				"PerformanceMark",
				"PerformanceMeasure",
				"PerformanceObserver",
				"PerformanceObserverEntryList",
				"PerformanceResourceTiming",
				"Promise",
				"Proxy",
				"QuotaExceededError",
				"RangeError",
				"ReadableByteStreamController",
				"ReadableStream",
				"ReadableStreamBYOBReader",
				"ReadableStreamBYOBRequest",
				"ReadableStreamDefaultController",
				"ReadableStreamDefaultReader",
				"ReferenceError",
				"Reflect",
				"RegExp",
				"Request",
				"Response",
				"Set",
				"SharedArrayBuffer",
				"Storage",
				"String",
				"SubtleCrypto",
				"SuppressedError",
				"Symbol",
				"SyntaxError",
				"Temporal",
				"TextDecoder",
				"TextDecoderStream",
				"TextEncoder",
				"TextEncoderStream",
				"TransformStream",
				"TransformStreamDefaultController",
				"TypeError",
				"URIError",
				"URL",
				"URLPattern",
				"URLSearchParams",
				"Uint16Array",
				"Uint32Array",
				"Uint8Array",
				"Uint8ClampedArray",
				"WeakMap",
				"WeakRef",
				"WeakSet",
				"WebAssembly",
				"WebSocket",
				"WritableStream",
				"WritableStreamDefaultController",
				"WritableStreamDefaultWriter",
				"__addDisposableResource",
				"__assign",
				"__asyncDelegator",
				"__asyncGenerator",
				"__asyncValues",
				"__await",
				"__awaiter",
				"__classPrivateFieldGet",
				"__classPrivateFieldIn",
				"__classPrivateFieldSet",
				"__createBinding",
				"__decorate",
				"__disposeResources",
				"__esDecorate",
				"__exportStar",
				"__extends",
				"__generator",
				"__importDefault",
				"__importStar",
				"__makeTemplateObject",
				"__metadata",
				"__param",
				"__propKey",
				"__read",
				"__rest",
				"__rewriteRelativeImportExtension",
				"__runInitializers",
				"__setFunctionName",
				"__spread",
				"__spreadArray",
				"__spreadArrays",
				"__values",
				"__vitest_index__",
				"__vitest_mocker__",
				"__vitest_required__",
				"__vitest_worker__",
				"__zod_globalConfig",
				"__zod_globalRegistry",
				"atob",
				"btoa",
				"clearImmediate",
				"clearInterval",
				"clearTimeout",
				"console",
				"crypto",
				"decodeURI",
				"decodeURIComponent",
				"encodeURI",
				"encodeURIComponent",
				"escape",
				"eval",
				"fetch",
				"global",
				"globalThis",
				"isFinite",
				"isNaN",
				"localStorage",
				"navigator",
				"parseFloat",
				"parseInt",
				"performance",
				"process",
				"queueMicrotask",
				"sessionStorage",
				"setImmediate",
				"setInterval",
				"setTimeout",
				"structuredClone",
				"undefined",
				"unescape",
			]);
			const BANNED: ReadonlySet<string> = new Set(["constructor", "__proto__"]);
			const WRAPPERS: ReadonlySet<string> = new Set([
				"ParenthesizedExpression",
				"TSAsExpression",
				"TSSatisfiesExpression",
				"TSNonNullExpression",
				"TSTypeAssertion",
				"TSInstantiationExpression",
				"ChainExpression",
			]);
			const VALUE_TS: ReadonlySet<string> = new Set([
				...WRAPPERS,
				"TSEnumDeclaration",
				"TSEnumBody",
				"TSEnumMember",
				"TSModuleDeclaration",
				"TSModuleBlock",
				"TSParameterProperty",
				"TSExportAssignment",
				"TSImportEqualsDeclaration",
				"TSExternalModuleReference",
				"TSAbstractMethodDefinition",
				"TSAbstractPropertyDefinition",
				"TSAbstractAccessorProperty",
				"TSNamespaceExportDeclaration",
			]);
			const TYPE_KEYS: ReadonlySet<string> = new Set([
				"typeAnnotation",
				"returnType",
				"typeParameters",
				"typeArguments",
				"superTypeArguments",
				"superTypeParameters",
				"implements",
			]);
			const SKIP_KEYS: ReadonlySet<string> = new Set([
				"type",
				"start",
				"end",
				"range",
				"loc",
				"parent",
			]);
			const FUNCTIONS: ReadonlySet<string> = new Set([
				"FunctionDeclaration",
				"FunctionExpression",
				"ArrowFunctionExpression",
			]);
			const NAMED: Readonly<Record<string, string>> = {
				LogicalExpression: "logical",
				ReturnStatement: "return",
				ArrowFunctionExpression: "return",
				SpreadElement: "spread",
				Property: "prop-value",
				ArrayExpression: "element",
				ExportSpecifier: "export",
				ExportDefaultDeclaration: "export",
				ClassDeclaration: "extends",
				ClassExpression: "extends",
				AwaitExpression: "await",
				YieldExpression: "yield",
				TemplateLiteral: "template",
				SequenceExpression: "sequence",
				ExpressionStatement: "discard",
				ThrowStatement: "throw",
				IfStatement: "test",
				SwitchStatement: "switch",
				ForOfStatement: "iterate",
				ForInStatement: "iterate",
				AssignmentPattern: "default",
				PropertyDefinition: "field",
			};
			const isAst = (value: unknown): value is Ast =>
				typeof value === "object" &&
				value !== null &&
				typeof Reflect.get(value, "type") === "string";
			const one = (node: Ast | undefined, key: string): Ast | undefined => {
				const value = node?.[key];
				return isAst(value) ? value : undefined;
			};
			const many = (node: Ast | undefined, key: string): (Ast | undefined)[] => {
				const value = node?.[key];
				return Array.isArray(value)
					? value.map((item: unknown) => (isAst(item) ? item : undefined))
					: [];
			};
			const word = (node: Ast | undefined, key: string): string | undefined => {
				const value = node?.[key];
				return typeof value === "string" ? value : undefined;
			};
			const cooked = (node: Ast | undefined): string | undefined => {
				const value = many(node, "quasis")[0]?.value;
				const text =
					typeof value === "object" && value !== null ? Reflect.get(value, "cooked") : undefined;
				return typeof text === "string" ? text : undefined;
			};
			const literalText = (node: Ast | undefined): string | null => {
				const value = node?.value;
				if (node?.type === "Literal" && typeof value === "string") return value;
				if (node?.type === "TemplateLiteral" && many(node, "expressions").length === 0)
					return cooked(node) ?? null;
				return null;
			};
			const memberName = (member: Ast): string | null => {
				const property = one(member, "property");
				if (member.computed !== true)
					return property?.type === "Identifier" || property?.type === "PrivateIdentifier"
						? (word(property, "name") ?? null)
						: null;
				const text = literalText(property);
				if (text !== null) return text;
				const number = property?.value;
				return property?.type === "Literal" && typeof number === "number" ? String(number) : null;
			};
			const resolve = (scope: Scope, name: string): Binding | undefined => {
				for (let at: Scope | undefined = scope; at !== undefined; at = at.parent) {
					const found = at.vars.get(name);
					if (found !== undefined) return found;
				}
				return undefined;
			};
			const startOf = (node: Ast | undefined): number => {
				const start = node?.start;
				return typeof start === "number" ? start : -1;
			};
			const analyse = (text: string, parse: Parse, seed: Map<number, string>): Facts | string[] => {
				const parsed = parse("compose.ts", text, { lang: "ts", sourceType: "module" });
				if (parsed.errors.length > 0) return parsed.errors.map((error) => error.message);
				const program = parsed.program;
				if (!isAst(program)) return ["no program"];
				const aliases = seed;
				const found: Facts = {
					imports: [],
					forbidden: [],
					free: new Set(),
					topThis: 0,
					pairs: new Set(),
					banned: [],
					literals: new Set(),
					aliases,
				};
				const bind = (scope: Scope, id: Ast | undefined, kind: string, value = false): void => {
					if (id === undefined) return;
					if (id.type === "Identifier") {
						const name = word(id, "name");
						if (name !== undefined)
							scope.vars.set(name, { kind, alias: aliases.get(startOf(id)) ?? null, value });
					} else if (id.type === "ObjectPattern") {
						for (const property of many(id, "properties"))
							bind(
								scope,
								property?.type === "RestElement"
									? one(property, "argument")
									: one(property, "value"),
								kind,
								value,
							);
					} else if (id.type === "ArrayPattern") {
						for (const element of many(id, "elements")) bind(scope, element, kind, value);
					} else if (id.type === "RestElement") bind(scope, one(id, "argument"), kind, value);
					else if (id.type === "AssignmentPattern") bind(scope, one(id, "left"), kind, value);
					else if (id.type === "TSParameterProperty")
						bind(scope, one(id, "parameter"), kind, value);
				};
				const hoistVars = (node: unknown, scope: Scope): void => {
					if (Array.isArray(node)) {
						for (const item of node) hoistVars(item, scope);
						return;
					}
					if (!isAst(node)) return;
					if (
						FUNCTIONS.has(node.type) ||
						node.type === "ClassDeclaration" ||
						node.type === "ClassExpression"
					)
						return;
					if (node.type === "VariableDeclaration" && node.kind === "var" && node.declare !== true)
						for (const declarator of many(node, "declarations"))
							bind(scope, one(declarator, "id"), "var");
					for (const key of Object.keys(node))
						if (!SKIP_KEYS.has(key) && !TYPE_KEYS.has(key)) hoistVars(node[key], scope);
				};
				const declareBlock = (statements: (Ast | undefined)[], scope: Scope): void => {
					for (const statement of statements) {
						let at = statement;
						if (
							(at?.type === "ExportNamedDeclaration" || at?.type === "ExportDefaultDeclaration") &&
							one(at, "declaration") !== undefined
						)
							at = one(at, "declaration");
						if (at === undefined || at.declare === true) continue;
						if (at.type === "VariableDeclaration" && at.kind !== "var")
							for (const declarator of many(at, "declarations"))
								bind(scope, one(declarator, "id"), String(at.kind));
						else if (
							(at.type === "FunctionDeclaration" || at.type === "ClassDeclaration") &&
							one(at, "id") !== undefined
						)
							bind(scope, one(at, "id"), at.type);
						else if (at.type === "TSEnumDeclaration" && one(at, "id")?.type === "Identifier")
							bind(scope, one(at, "id"), at.type);
						else if (at.type === "TSImportEqualsDeclaration")
							bind(scope, one(at, "id"), "import-equals");
						else if (at.type === "ImportDeclaration")
							for (const specifier of many(at, "specifiers"))
								if (
									(word(at, "importKind") ?? "value") === "value" &&
									(word(specifier, "importKind") ?? "value") === "value"
								)
									bind(scope, one(specifier, "local"), "import", true);
					}
				};
				const rootOf = (id: Ast, scope: Scope): { root: string; free: boolean } | null => {
					const name = word(id, "name") ?? "";
					const binding = resolve(scope, name);
					if (binding === undefined) return { root: name, free: true };
					if (binding.alias !== null) return { root: binding.alias, free: false };
					if (binding.kind === "import" && binding.value) return { root: name, free: false };
					return null;
				};
				const staticPath = (start: Ast | undefined, scope: Scope): string | null => {
					let node = start;
					while (node !== undefined && WRAPPERS.has(node.type)) node = one(node, "expression");
					if (node === undefined) return null;
					if (node.type === "Identifier") return rootOf(node, scope)?.root ?? null;
					if (node.type === "MemberExpression") {
						const object = staticPath(one(node, "object"), scope);
						const name = memberName(node);
						return object !== null && name !== null ? `${object}.${name}` : null;
					}
					return null;
				};
				const destructure = (pattern: Ast, path: string, out: [string, string][]): void => {
					for (const property of many(pattern, "properties")) {
						if (property === undefined) continue;
						if (property.type === "RestElement") {
							out.push([path, "rest"]);
							continue;
						}
						const keyNode = one(property, "key");
						const key =
							property.computed === true
								? literalText(keyNode)
								: keyNode?.type === "Identifier"
									? (word(keyNode, "name") ?? null)
									: literalText(keyNode);
						if (key === null) {
							out.push([path, "computed"]);
							continue;
						}
						out.push([path, `member:${key}`]);
						let target = one(property, "value");
						if (target?.type === "AssignmentPattern") target = one(target, "left");
						if (target?.type === "Identifier") {
							aliases.set(startOf(target), `${path}.${key}`);
							out.push([`${path}.${key}`, "alias"]);
						} else if (target?.type === "ObjectPattern") destructure(target, `${path}.${key}`, out);
						else out.push([`${path}.${key}`, "iterate"]);
					}
				};
				const uses = (stack: Frame[], root: string, scope: Scope): [string, string][] => {
					const out: [string, string][] = [];
					let path = root;
					let at = stack.length - 1;
					for (;;) {
						const frame = stack[at];
						const parentFrame = stack[at - 1];
						if (frame === undefined || parentFrame === undefined) {
							out.push([path, "top"]);
							break;
						}
						const parent = parentFrame.node;
						const key = frame.key;
						if (WRAPPERS.has(parent.type) && key === "expression") {
							at--;
							continue;
						}
						if (parent.type === "MemberExpression" && key === "object") {
							const name = memberName(parent);
							if (name === null) {
								out.push([path, "computed"]);
								break;
							}
							out.push([path, `member:${name}`]);
							path = `${path}.${name}`;
							at--;
							continue;
						}
						if (
							(parent.type === "CallExpression" && key === "callee") ||
							(parent.type === "TaggedTemplateExpression" && key === "tag")
						) {
							out.push([path, "call"]);
							break;
						}
						if (parent.type === "NewExpression" && key === "callee") {
							out.push([path, "new"]);
							break;
						}
						if (
							(parent.type === "CallExpression" || parent.type === "NewExpression") &&
							key === "arguments"
						) {
							const callee =
								parent.type === "CallExpression" ? staticPath(one(parent, "callee"), scope) : null;
							const literal = literalText(many(parent, "arguments")[1]);
							if (
								(callee === "Reflect.get" || callee === "Object.getOwnPropertyDescriptor") &&
								frame.index === 0 &&
								literal !== null
							) {
								out.push([path, `member:${literal}`]);
								path = `${path}.${literal}`;
								at--;
								continue;
							}
							if (callee === "Reflect.apply" && frame.index === 0) {
								out.push([path, "call"]);
								break;
							}
							out.push([path, "arg"]);
							break;
						}
						if (parent.type === "VariableDeclarator" && key === "init") {
							const id = one(parent, "id");
							if (id?.type === "ObjectPattern") destructure(id, path, out);
							else out.push([path, id?.type === "Identifier" ? "init" : "iterate"]);
							break;
						}
						if (parent.type === "AssignmentExpression") {
							const left = one(parent, "left");
							if (key === "right" && left?.type === "ObjectPattern") destructure(left, path, out);
							else out.push([path, key === "left" ? "write" : "assign"]);
							break;
						}
						if (parent.type === "UpdateExpression") {
							out.push([path, "write"]);
							break;
						}
						if (parent.type === "UnaryExpression") {
							const operator = word(parent, "operator");
							out.push([path, operator === "delete" ? "write" : `unary:${operator}`]);
							break;
						}
						if (parent.type === "BinaryExpression") {
							out.push([path, `binary:${word(parent, "operator")}`]);
							break;
						}
						const named =
							parent.type === "ConditionalExpression"
								? key === "test"
									? "test"
									: "cond-value"
								: NAMED[parent.type];
						out.push([path, named ?? `other:${parent.type}.${key}`]);
						break;
					}
					return out;
				};
				const record = (id: Ast, stack: Frame[], scope: Scope): void => {
					const reached = rootOf(id, scope);
					if (reached === null) return;
					const name = word(id, "name") ?? "";
					if (reached.free) found.free.add(name);
					if (reached.free && !FREE.has(name)) return;
					if (name === "undefined" && reached.free) return;
					for (const [path, use] of uses(stack, reached.root, scope))
						found.pairs.add(`${path} ${use}`);
				};
				const bannedName = (name: string | null | undefined, where: string): void => {
					if (name !== null && name !== undefined && BANNED.has(name))
						found.banned.push(`${where} ${name}`);
				};
				const child = (
					parent: Ast,
					key: string,
					stack: Frame[],
					scope: Scope,
					context: Context,
				): void => {
					const value = parent[key];
					const inner = TYPE_KEYS.has(key) ? { ...context, type: true } : context;
					if (Array.isArray(value)) {
						for (const [index, item] of value.entries()) {
							if (!isAst(item)) continue;
							stack.push({ node: item, key, index });
							walkNode(item, stack, scope, inner);
							stack.pop();
						}
					} else if (isAst(value)) {
						stack.push({ node: value, key, index: -1 });
						walkNode(value, stack, scope, inner);
						stack.pop();
					}
				};
				const children = (
					node: Ast,
					stack: Frame[],
					scope: Scope,
					context: Context,
					skip: ReadonlySet<string> = new Set(),
				): void => {
					for (const key of Object.keys(node))
						if (!SKIP_KEYS.has(key) && !skip.has(key)) child(node, key, stack, scope, context);
				};
				const patternDefaults = (
					pattern: Ast | undefined,
					stack: Frame[],
					scope: Scope,
					context: Context,
				): void => {
					if (pattern === undefined) return;
					if (pattern.type === "Identifier")
						child(pattern, "typeAnnotation", stack, scope, context);
					else if (pattern.type === "ObjectPattern") {
						for (const property of many(pattern, "properties")) {
							if (property === undefined) continue;
							stack.push({ node: property, key: "properties", index: -1 });
							if (property.type === "RestElement")
								patternDefaults(one(property, "argument"), stack, scope, context);
							else {
								if (property.computed === true) child(property, "key", stack, scope, context);
								else {
									const keyNode = one(property, "key");
									bannedName(word(keyNode, "name") ?? literalText(keyNode), "destructured");
								}
								const value = one(property, "value");
								if (value !== undefined) {
									stack.push({ node: value, key: "value", index: -1 });
									patternDefaults(value, stack, scope, context);
									stack.pop();
								}
							}
							stack.pop();
						}
						child(pattern, "typeAnnotation", stack, scope, context);
					} else if (pattern.type === "ArrayPattern") {
						for (const element of many(pattern, "elements"))
							if (element !== undefined) patternDefaults(element, stack, scope, context);
						child(pattern, "typeAnnotation", stack, scope, context);
					} else if (pattern.type === "RestElement") {
						patternDefaults(one(pattern, "argument"), stack, scope, context);
						child(pattern, "typeAnnotation", stack, scope, context);
					} else if (pattern.type === "AssignmentPattern") {
						const left = one(pattern, "left");
						if (left !== undefined) {
							stack.push({ node: left, key: "left", index: -1 });
							patternDefaults(left, stack, scope, context);
							stack.pop();
						}
						child(pattern, "right", stack, scope, context);
					} else if (pattern.type === "TSParameterProperty")
						patternDefaults(one(pattern, "parameter"), stack, scope, context);
					else walkNode(pattern, stack, scope, context);
				};
				const functionScope = (node: Ast, stack: Frame[], scope: Scope, context: Context): void => {
					const inner: Scope = { parent: scope, vars: new Map() };
					const bound = {
						...context,
						thisBound: node.type === "ArrowFunctionExpression" ? context.thisBound : true,
					};
					if (node.type !== "ArrowFunctionExpression")
						inner.vars.set("arguments", { kind: "arguments", alias: null, value: false });
					if (node.type === "FunctionExpression" && one(node, "id") !== undefined)
						bind(inner, one(node, "id"), "fn-name");
					for (const parameter of many(node, "params")) bind(inner, parameter, "param");
					child(node, "typeParameters", stack, inner, bound);
					for (const parameter of many(node, "params")) {
						if (parameter === undefined) continue;
						stack.push({ node: parameter, key: "params", index: -1 });
						patternDefaults(parameter, stack, inner, bound);
						stack.pop();
					}
					child(node, "returnType", stack, inner, bound);
					const body = one(node, "body");
					if (body?.type === "BlockStatement") {
						const statements = many(body, "body");
						hoistVars(statements, inner);
						declareBlock(statements, inner);
						stack.push({ node: body, key: "body", index: -1 });
						for (const [index, statement] of statements.entries()) {
							if (statement === undefined) continue;
							stack.push({ node: statement, key: "body", index });
							walkNode(statement, stack, inner, bound);
							stack.pop();
						}
						stack.pop();
					} else if (body !== undefined) child(node, "body", stack, inner, bound);
				};
				const assignTargets = (
					pattern: Ast,
					stack: Frame[],
					scope: Scope,
					context: Context,
				): void => {
					if (pattern.type === "ObjectPattern") {
						for (const property of many(pattern, "properties")) {
							if (property === undefined) continue;
							stack.push({ node: property, key: "properties", index: -1 });
							if (property.type === "RestElement") {
								const argument = one(property, "argument");
								if (argument !== undefined) assignTargets(argument, stack, scope, context);
							} else {
								if (property.computed === true) child(property, "key", stack, scope, context);
								else {
									const keyNode = one(property, "key");
									bannedName(word(keyNode, "name") ?? literalText(keyNode), "destructured");
								}
								const value = one(property, "value");
								if (value !== undefined) {
									stack.push({ node: value, key: "value", index: -1 });
									assignTargets(value, stack, scope, context);
									stack.pop();
								}
							}
							stack.pop();
						}
					} else if (pattern.type === "ArrayPattern") {
						for (const element of many(pattern, "elements"))
							if (element !== undefined) assignTargets(element, stack, scope, context);
					} else if (pattern.type === "AssignmentPattern") {
						const left = one(pattern, "left");
						if (left !== undefined) assignTargets(left, stack, scope, context);
						child(pattern, "right", stack, scope, context);
					} else if (pattern.type === "RestElement") {
						const argument = one(pattern, "argument");
						if (argument !== undefined) assignTargets(argument, stack, scope, context);
					} else walkNode(pattern, stack, scope, context);
				};
				const walkNode = (node: Ast, stack: Frame[], scope: Scope, context: Context): void => {
					const type = node.type;
					if (
						node.declare === true &&
						(type.endsWith("Declaration") || type === "TSDeclareFunction")
					)
						found.forbidden.push("declare");
					if (context.type || (type.startsWith("TS") && !VALUE_TS.has(type))) {
						if (type === "Identifier") return;
						children(node, stack, scope, { ...context, type: true });
						return;
					}
					if (type === "TSModuleDeclaration") found.forbidden.push("namespace");
					if (type === "TSEnumDeclaration") found.forbidden.push("enum");
					if (type === "TSImportEqualsDeclaration") found.forbidden.push("import-equals");
					if (type === "TSExportAssignment") found.forbidden.push("export-equals");
					if (type === "Decorator") found.forbidden.push("decorator");
					if (
						type === "VariableDeclaration" &&
						(node.kind === "using" || node.kind === "await using")
					)
						found.forbidden.push("using");
					if (node.declare === true) return;
					switch (type) {
						case "Program": {
							for (const statement of many(node, "body")) {
								if (statement?.type === "ImportDeclaration") {
									const kind = word(statement, "importKind") ?? "value";
									const specifiers = many(statement, "specifiers").map((specifier) => {
										const kindOf =
											kind === "type" || word(specifier, "importKind") === "type"
												? "type"
												: "value";
										const imported = one(specifier, "imported");
										const name =
											specifier?.type === "ImportSpecifier"
												? (word(imported, "name") ?? word(imported, "value"))
												: specifier?.type === "ImportDefaultSpecifier"
													? "default"
													: "*";
										return `${name}>${word(one(specifier, "local"), "name")}:${kindOf}`;
									});
									found.imports.push(
										`import ${kind} ${String(one(statement, "source")?.value)} {${specifiers.sort().join(",")}}`,
									);
								}
								if (
									(statement?.type === "ExportNamedDeclaration" ||
										statement?.type === "ExportAllDeclaration") &&
									one(statement, "source") !== undefined
								)
									found.imports.push(`export-from ${String(one(statement, "source")?.value)}`);
								if (
									statement?.type === "TSImportEqualsDeclaration" &&
									one(statement, "moduleReference")?.type === "TSExternalModuleReference"
								)
									found.forbidden.push("import-equals require");
							}
							const statements = many(node, "body");
							hoistVars(statements, scope);
							declareBlock(statements, scope);
							children(node, stack, scope, context);
							return;
						}
						case "ImportDeclaration":
						case "ExportAllDeclaration":
						case "PrivateIdentifier":
						case "BreakStatement":
						case "ContinueStatement":
						case "StaticBlockStatement":
							return;
						case "ExportNamedDeclaration": {
							if (one(node, "source") !== undefined) return;
							child(node, "declaration", stack, scope, context);
							for (const [index, specifier] of many(node, "specifiers").entries()) {
								if (specifier === undefined) continue;
								stack.push({ node: specifier, key: "specifiers", index });
								const local = one(specifier, "local");
								if (local?.type === "Identifier") {
									stack.push({ node: local, key: "local", index: -1 });
									record(local, stack, scope);
									stack.pop();
								}
								stack.pop();
							}
							return;
						}
						case "ImportExpression":
							found.forbidden.push("import()");
							children(node, stack, scope, context);
							return;
						case "MetaProperty":
							if (word(one(node, "meta"), "name") === "import") found.forbidden.push("import.meta");
							return;
						case "WithStatement":
							found.forbidden.push("with");
							children(node, stack, scope, context);
							return;
						case "ThisExpression":
							if (!context.thisBound) found.topThis++;
							return;
						case "Identifier": {
							const name = word(node, "name") ?? "";
							if (
								(name === "require" ||
									name === "createRequire" ||
									name === "eval" ||
									name === "Function") &&
								resolve(scope, name) === undefined
							)
								found.forbidden.push(name);
							record(node, stack, scope);
							return;
						}
						case "Literal": {
							const value = node.value;
							if (typeof value === "string") found.literals.add(value);
							return;
						}
						case "TemplateLiteral":
							if (many(node, "expressions").length === 0) found.literals.add(cooked(node) ?? "");
							children(node, stack, scope, context);
							return;
						case "MemberExpression": {
							child(node, "object", stack, scope, context);
							if (node.computed === true) child(node, "property", stack, scope, context);
							const name = memberName(node);
							if (name !== null) {
								bannedName(name, "member");
								if (name === "require" || name === "createRequire")
									found.forbidden.push(`member ${name}`);
							}
							return;
						}
						case "Property": {
							const key = one(node, "key");
							if (node.computed === true) child(node, "key", stack, scope, context);
							else bannedName(word(key, "name") ?? literalText(key), "key");
							child(node, "value", stack, scope, context);
							return;
						}
						case "MethodDefinition":
						case "TSAbstractMethodDefinition":
						case "PropertyDefinition":
						case "TSAbstractPropertyDefinition":
						case "AccessorProperty": {
							const key = one(node, "key");
							if (node.computed === true) child(node, "key", stack, scope, context);
							else if (node.kind !== "constructor")
								bannedName(word(key, "name") ?? literalText(key), "class member");
							child(node, "typeAnnotation", stack, scope, context);
							child(node, "decorators", stack, scope, context);
							child(
								node,
								"value",
								stack,
								scope,
								type.includes("Property") ? { ...context, thisBound: true } : context,
							);
							return;
						}
						case "StaticBlock": {
							const inner: Scope = { parent: scope, vars: new Map() };
							declareBlock(many(node, "body"), inner);
							children(node, stack, inner, { ...context, thisBound: true });
							return;
						}
						case "LabeledStatement":
							child(node, "body", stack, scope, context);
							return;
						case "FunctionDeclaration":
						case "FunctionExpression":
						case "ArrowFunctionExpression":
							functionScope(node, stack, scope, context);
							return;
						case "ClassDeclaration":
						case "ClassExpression": {
							const inner: Scope = { parent: scope, vars: new Map() };
							if (type === "ClassExpression" && one(node, "id") !== undefined)
								bind(inner, one(node, "id"), "class-name");
							child(node, "decorators", stack, scope, context);
							child(node, "superClass", stack, scope, context);
							for (const key of [
								"typeParameters",
								"superTypeArguments",
								"superTypeParameters",
								"implements",
							])
								child(node, key, stack, inner, { ...context, type: true });
							child(node, "body", stack, inner, context);
							return;
						}
						case "BlockStatement": {
							const inner: Scope = { parent: scope, vars: new Map() };
							declareBlock(many(node, "body"), inner);
							children(node, stack, inner, context);
							return;
						}
						case "ForStatement":
						case "ForInStatement":
						case "ForOfStatement": {
							const inner: Scope = { parent: scope, vars: new Map() };
							const head = one(node, type === "ForStatement" ? "init" : "left");
							if (head?.type === "VariableDeclaration" && head.kind !== "var")
								for (const declarator of many(head, "declarations"))
									bind(inner, one(declarator, "id"), String(head.kind));
							children(node, stack, inner, context);
							return;
						}
						case "SwitchStatement": {
							const inner: Scope = { parent: scope, vars: new Map() };
							for (const each of many(node, "cases")) declareBlock(many(each, "consequent"), inner);
							child(node, "discriminant", stack, scope, context);
							child(node, "cases", stack, inner, context);
							return;
						}
						case "CatchClause": {
							const inner: Scope = { parent: scope, vars: new Map() };
							const parameter = one(node, "param");
							if (parameter !== undefined) {
								bind(inner, parameter, "catch");
								stack.push({ node: parameter, key: "param", index: -1 });
								patternDefaults(parameter, stack, inner, context);
								stack.pop();
							}
							child(node, "body", stack, inner, context);
							return;
						}
						case "VariableDeclaration":
							child(node, "declarations", stack, scope, context);
							return;
						case "VariableDeclarator": {
							const id = one(node, "id");
							if (id !== undefined) {
								stack.push({ node: id, key: "id", index: -1 });
								patternDefaults(id, stack, scope, context);
								stack.pop();
							}
							child(node, "init", stack, scope, context);
							return;
						}
						case "AssignmentExpression": {
							const left = one(node, "left");
							if (
								left !== undefined &&
								(left.type === "ObjectPattern" || left.type === "ArrayPattern")
							) {
								stack.push({ node: left, key: "left", index: -1 });
								assignTargets(left, stack, scope, context);
								stack.pop();
							} else child(node, "left", stack, scope, context);
							child(node, "right", stack, scope, context);
							return;
						}
						case "TSEnumDeclaration":
						case "TSModuleDeclaration":
							children(node, stack, scope, context, new Set(["id"]));
							return;
						default:
							children(node, stack, scope, context);
					}
				};
				walkNode(
					program,
					[{ node: program, key: "program", index: -1 }],
					{ parent: undefined, vars: new Map() },
					{
						type: false,
						thisBound: false,
					},
				);
				return found;
			};
			const failed: string[] = [];
			const detail: string[] = [];
			let parse: Parse | undefined;
			let version = "unread";
			try {
				const viaVite = createRequire(createRequire(import.meta.url).resolve("vite"));
				const utils = viaVite.resolve("rolldown/utils");
				const manifest: unknown = JSON.parse(
					readFileSync(path.join(path.dirname(utils), "..", "package.json"), "utf8"),
				);
				const loaded: unknown = viaVite("rolldown/utils");
				const name =
					typeof manifest === "object" && manifest !== null
						? Reflect.get(manifest, "name")
						: undefined;
				version = String(
					typeof manifest === "object" && manifest !== null
						? Reflect.get(manifest, "version")
						: undefined,
				);
				const parseSync =
					typeof loaded === "object" && loaded !== null
						? Reflect.get(loaded, "parseSync")
						: undefined;
				if (name === "rolldown" && typeof parseSync === "function") parse = parseSync as Parse;
				else detail.push(`the parser: ${String(name)} ${version}`);
			} catch (error) {
				detail.push(`the parser: ${error instanceof Error ? error.message : String(error)}`);
			}
			if (parse === undefined) failed.push("load");
			else {
				const source = readFileSync(path.join(PACKAGE, "src", "compose.ts"), "utf8");
				const first = analyse(source, parse, new Map());
				const facts = Array.isArray(first) ? first : analyse(source, parse, first.aliases);
				if (Array.isArray(facts)) {
					failed.push("parse");
					detail.push(...facts.map((message) => `parse: ${message}`));
				} else {
					const imports = [...facts.imports].sort();
					const checks: [string, string[]][] = [
						[
							"a",
							imports.join("\n") === [...IMPORTS].sort().join("\n")
								? []
								: [
										...imports.filter((line) => !IMPORTS.includes(line)),
										...IMPORTS.filter((line) => !imports.includes(line)).map(
											(line) => `missing ${line}`,
										),
									],
						],
						["b", facts.forbidden],
						["c", [...facts.free].filter((name) => !FREE.has(name))],
						["d", facts.topThis > 0 ? [`this ${facts.topThis}`] : []],
						["e", [...facts.pairs].filter((use) => !USES.has(use))],
						[
							"f",
							[
								...facts.banned,
								...[...facts.literals]
									.filter((text) => GLOBALS.has(text) || BANNED.has(text))
									.map((text) => `literal ${text}`),
							],
						],
					];
					for (const [letter, list] of checks)
						if (list.length > 0) {
							failed.push(letter);
							detail.push(`${letter}: ${[...new Set(list)].slice(0, 6).join(" | ")}`);
						}
				}
			}
			if (failed.length > 0)
				throw new Error(
					`compose.ts reach row: ${failed.join("")}\n${version}\n${detail.join("\n")}`,
				);
		}
		// compose.ts reaches nothing new: end of the check.
	});

	it("restores a file whose sign-in credentials were dropped, in the one start write", async () => {
		listen();
		const seam = await openComposedHub();
		try {
			const instance = seam.instances.signIn;
			const signed = await seam.grant(signInDeps().sink, { instance });
			const builtin = seam.vault.addProviderKey(seam.instances.apiKey);
			const before = seam.row(instance);
			const front = await seam.authFront();
			const sent = front.requests.length;
			const net = network();
			await net.run(() => seam.restart({ restore: true }));
			const row = seam.row(instance);
			const signal = new AbortController().signal;
			const hint = await signInDeps().hints.signInHint(instance, signal);
			const token: unknown = await seam.holder.kinds
				.get("siwc")
				?.token(signed.reference, planBinding(instance), signal, async () => "dytest used")
				.then(
					() => "used",
					(reason: unknown) => reason,
				);
			expect({
				row: row && {
					signIn: row.signIn,
					notice: row.notice,
					credential: row.credential,
					refreshUnanswered: row.refreshUnanswered,
					hostId: row.hostId === before?.hostId,
					clientId: row.clientId !== null && row.clientId === before?.clientId,
				},
				builtin: seam.vault.peek(builtin)?.kind,
				hint,
				token:
					token instanceof seam.runtime.CredentialRefusal
						? [token.code, token.status, token.recovery]
						: token,
				events: [...seam.events],
				sent: front.requests.length - sent,
				resolved: [...net.resolved],
				dialed: net.dialed.length,
			}).toEqual({
				row: {
					signIn: "signed-out",
					notice: "restored",
					credential: null,
					refreshUnanswered: false,
					hostId: true,
					clientId: true,
				},
				builtin: "provider-key",
				hint: null,
				token: ["REAUTH_REQUIRED", 401, "reauth"],
				events: [
					"migrate siwc",
					"migrated siwc",
					"hasCredentialInTransaction",
					"write",
					"registerCredentialKind",
					"registerAdminOp",
					"registerAdminOp",
					"registerBeforeRemove",
					"registerInstanceHosts",
				],
				sent: 0,
				resolved: [],
				dialed: 0,
			});
		} finally {
			await seam.close();
		}
	});

	it("answers an API-key instance and an unknown one as no sign-in instance", async () => {
		listen();
		const answers = async (seam: ComposeSeam, instances: readonly string[]) => {
			const net = network();
			const names = seam.tables().filter((name) => name.startsWith("siwc_"));
			const state = () => ({
				rows: seam.vault.rows(),
				namespace: seam.store.read((db) =>
					names.map((name) => db.all(`SELECT * FROM main."${name}"`)),
				),
				audit: auditRows(seam.store),
			});
			const before = state();
			const ran: unknown[] = [];
			for (const instance of instances) {
				const connect = await net.run(() => runOp(seam.adminOps, SIWC_CONNECT_KIND, instance));
				const disconnect = await net.run(() => runOp(seam.adminOps, DISCONNECT, instance));
				ran.push({
					connect: connect?.done,
					flow: connect && signInMade().flow(connect.id),
					disconnect: disconnect?.done,
				});
			}
			expect(state()).toEqual(before);
			return { ran, resolved: [...net.resolved], dialed: net.dialed.length };
		};
		const refused = {
			connect: { ok: false, code: "INSTANCE_UNKNOWN", notices: [SIWC_NOT_SIWC_LINE] },
			flow: undefined,
			disconnect: { ok: false, code: "NOT_FOUND", notices: [SIWC_NOT_SIWC_LINE] },
		};
		const quiet = { resolved: [], dialed: 0 };
		const seam = await openComposedHub();
		try {
			seam.vault.addProviderKey(seam.instances.apiKey);
			expect(await answers(seam, [seam.instances.apiKey, ulid()])).toEqual({
				...quiet,
				ran: [refused, refused],
			});
		} finally {
			await seam.close();
		}
		const failing = standInLookup({ throws: true });
		const other = await openComposedHub({ lookup: (instance) => failing.lookup(instance) });
		try {
			expect(await answers(other, [ulid()])).toEqual({ ...quiet, ran: [refused] });
		} finally {
			await other.close();
		}
	});

	it("makes refusals and refresh failures with the runtime list's classes", async () => {
		listen();
		const seam = await openComposedHub();
		try {
			const { refusal, refreshFailure } = credentialDeps();
			const codes = Object.entries(SIWC_SESSION_CODES) as [
				SiwcSessionCode,
				(typeof SIWC_SESSION_CODES)[SiwcSessionCode],
			][];
			const made = codes.map(([code, { status, recovery }]) => {
				const error = refusal(code, status, recovery);
				return {
					runtime: error instanceof seam.runtime.CredentialRefusal,
					prototype: Object.getPrototypeOf(error) === CredentialRefusal.prototype,
					code: (error as CredentialRefusal).code,
					status: (error as CredentialRefusal).status,
					recovery: (error as CredentialRefusal).recovery,
					fresh: refusal(code, status, recovery) !== error,
				};
			});
			expect(made).toEqual(
				codes.map(([code, { status, recovery }]) => ({
					runtime: true,
					prototype: true,
					code,
					status,
					recovery,
					fresh: true,
				})),
			);
			const statuses = [401, 403, 503] as const;
			const mismatched = codes.flatMap(([code, { status, recovery }]) =>
				statuses
					.filter((other) => other !== status)
					.map((other) => {
						try {
							refusal(code, other, recovery);
							return "made";
						} catch (error) {
							return error instanceof TypeError ? "refused" : "thrown";
						}
					}),
			);
			expect(mismatched).toEqual(mismatched.map(() => "refused"));
			const failure = refreshFailure("temporary");
			expect({
				error: failure instanceof CredentialRefreshError,
				failure: (failure as CredentialRefreshError).failure,
				fresh: refreshFailure("temporary") !== failure,
			}).toEqual({ error: true, failure: "temporary", fresh: true });
			const others = ["invalid_grant", "TEMPORARY", " temporary", "", undefined, null, {}];
			expect(
				others.map((other) => {
					try {
						refreshFailure(other as "temporary");
						return "made";
					} catch (error) {
						return error instanceof TypeError ? "refused" : "thrown";
					}
				}),
			).toEqual(others.map(() => "refused"));
		} finally {
			await seam.close();
		}
	});

	it("shows nothing of the composition but its own parts", async () => {
		listen();
		const { isProxy } = await import("node:util/types");
		const seam = await openComposedHub();
		try {
			const { composition } = seam;
			let cloned: string;
			try {
				structuredClone(composition);
				cloned = "cloned";
			} catch (error) {
				cloned = (error as { name?: unknown }).name === "DataCloneError" ? "refused" : "thrown";
			}
			const keys = Reflect.ownKeys(composition);
			// The name and length each member function is declared with, by its key.
			const named = new Map<string, readonly [string, number]>([
				["beginCall", ["beginSiwcCall", 1]],
				["closeCall", ["closeSiwcCall", 1]],
				["approvalWindow", ["approvalWindow", 1]],
				["readState", ["readState", 1]],
				["close", ["close", 0]],
				["settled", ["settled", 0]],
				["toJSON", ["redacted", 0]],
				["wrap", ["wrap", 1]],
				["Symbol(nodejs.util.inspect.custom)", ["shown", 0]],
			]);
			// What the members hold, at any depth: nothing but a member function's own length and name,
			// as declared, and an ordinary function's prototype, whose one key is its constructor.
			const reached: string[] = [];
			const seen = new Set<unknown>();
			const plainPrototype = (fn: unknown, prototype: unknown): boolean =>
				typeof prototype === "object" &&
				prototype !== null &&
				Object.getPrototypeOf(prototype) === Object.prototype &&
				Reflect.ownKeys(prototype).length === 1 &&
				Object.getOwnPropertyDescriptor(prototype, "constructor")?.value === fn;
			const proxies: string[] = isProxy(composition) ? ["composition"] : [];
			const walk = (at: string, value: unknown): void => {
				if ((typeof value !== "object" && typeof value !== "function") || value === null) return;
				if (isProxy(value)) proxies.push(at);
				if (seen.has(value)) return;
				seen.add(value);
				const pinned = named.get(at);
				for (const key of Reflect.ownKeys(value)) {
					const descriptor = Object.getOwnPropertyDescriptor(value, key);
					const where = `${at}.${String(key)}`;
					for (const held of [descriptor?.value, descriptor?.get, descriptor?.set])
						if (isProxy(held)) proxies.push(where);
					if (
						typeof value === "function" &&
						pinned !== undefined &&
						descriptor !== undefined &&
						Object.hasOwn(descriptor, "value") &&
						((key === "length" && descriptor.value === pinned[1]) ||
							(key === "name" && descriptor.value === pinned[0]))
					)
						continue;
					if (
						typeof value === "function" &&
						key === "prototype" &&
						plainPrototype(value, descriptor?.value)
					)
						continue;
					reached.push(where);
					walk(where, descriptor?.value);
					walk(where, descriptor?.get);
					walk(where, descriptor?.set);
				}
			};
			const accessors: string[] = [];
			for (const key of keys) {
				const descriptor = Object.getOwnPropertyDescriptor(composition, key);
				if (
					descriptor === undefined ||
					!Object.hasOwn(descriptor, "value") ||
					Object.hasOwn(descriptor, "get") ||
					Object.hasOwn(descriptor, "set")
				) {
					accessors.push(String(key));
					walk(String(key), descriptor?.get);
					walk(String(key), descriptor?.set);
				} else walk(String(key), descriptor.value);
			}
			const asyncPrototype: unknown = Object.getPrototypeOf(async () => undefined);
			const prototypeOf = (value: unknown): string => {
				const prototype: unknown = Object.getPrototypeOf(value);
				if (prototype === null) return "null";
				if (prototype === Function.prototype) return "Function.prototype";
				return prototype === asyncPrototype ? "AsyncFunction.prototype" : "another object";
			};
			expect({
				strings: keys.filter((key) => typeof key === "string").sort(),
				symbols: keys.filter((key) => typeof key === "symbol"),
				frozen: Object.isFrozen(composition),
				prototype: Object.getPrototypeOf(composition),
				json: JSON.stringify(composition),
				shown: inspect(composition),
				cloned,
				reached,
				accessors,
				proxies,
				names: Object.fromEntries(
					keys.flatMap((key): [string, unknown[]][] => {
						const value: unknown = Object.getOwnPropertyDescriptor(composition, key)?.value;
						if (typeof value !== "function") return [];
						const held = (name: string): unknown =>
							Object.getOwnPropertyDescriptor(value, name)?.value;
						return [[String(key), [held("name"), held("length")]]];
					}),
				),
				prototypes: Object.fromEntries(
					keys.map((key) => [String(key), prototypeOf(Reflect.get(composition, key))]),
				),
			}).toEqual({
				strings: [
					"approvalWindow",
					"beginCall",
					"close",
					"closeCall",
					"readState",
					"registry",
					"settled",
					"toJSON",
					"wrap",
				],
				symbols: [Symbol.for("nodejs.util.inspect.custom")],
				frozen: true,
				prototype: null,
				json: '"[REDACTED]"',
				shown: "[SiwcComposition]",
				cloned: "refused",
				reached: [],
				accessors: [],
				proxies: [],
				names: Object.fromEntries(named),
				prototypes: {
					approvalWindow: "Function.prototype",
					beginCall: "Function.prototype",
					close: "Function.prototype",
					closeCall: "Function.prototype",
					readState: "Function.prototype",
					registry: "null",
					settled: "AsyncFunction.prototype",
					toJSON: "Function.prototype",
					wrap: "Function.prototype",
					"Symbol(nodejs.util.inspect.custom)": "Function.prototype",
				},
			});
		} finally {
			await seam.close();
		}
		// Over stand-ins that note each call: composing, each part and a failed composition do no more to
		// the caller's things than the services' own work, and close() leaves the store open.
		const calls: string[] = [];
		const noted = (name: string, real: object): object =>
			new Proxy(real, {
				get: (target, key): unknown => {
					const held: unknown = Reflect.get(target, key, target);
					if (typeof held !== "function") return held;
					return (...args: unknown[]): unknown => {
						calls.push(`${name} ${String(key)}`);
						return Reflect.apply(held, target, args);
					};
				},
			});
		const noting = (of: ComposeSeam): HubCompositionContext => {
			const lookup = (instance: string): unknown => {
				calls.push("lookup");
				return of.instances.lookup(instance);
			};
			const change: Record<string, PropertyDescriptor> = { lookup: { value: lookup } };
			for (const name of ["store", "audit", "clock", "vault", "adminOps", "lifecycle"] as const)
				change[name] = { value: noted(name, of[name]) };
			return of.seamContext(change);
		};
		const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
		const composing = [
			"store migrate",
			"store write",
			"adminOps registerAdminOp",
			"adminOps registerAdminOp",
			"lifecycle registerBeforeRemove",
			"lifecycle registerInstanceHosts",
		];
		const watched = await openComposeSeam({
			runtime: (list) => ({
				...list,
				newId: (now) => {
					calls.push("newId");
					return list.newId(now);
				},
			}),
		});
		try {
			const composition = await watched.compose(noting(watched));
			const instance = watched.instances.signIn;
			const stranger = ulid();
			const credentials = credentialDeps();
			const signIn = signInDeps();
			const signal = new AbortController().signal;
			const { candidate } = planRequest();
			const request = (guarded: SiwcPlanBroker, call: SiwcCall) =>
				guarded.execute(call, candidate, nativeBinding(), REFERENCE, siwcBinding(instance), signal);
			const steps: [string, string[], () => unknown][] = [
				["the credentials' describe", ["lookup"], () => credentials.instances.describe(instance)],
				["the sign-in's describe", ["lookup"], () => signIn.instances.describe(instance)],
				["a hint", ["store read"], () => signIn.hints.signInHint(instance, signal)],
				["a connect", ["lookup"], () => runOp(watched.adminOps, SIWC_CONNECT_KIND, stranger)],
				["a disconnect", ["lookup"], () => runOp(watched.adminOps, DISCONNECT, stranger)],
				[
					"a plan call",
					[],
					async () => {
						const guarded = composition.wrap(recordingBroker([], []));
						const call = composition.beginCall({
							instance,
							operation: "ai_draft_generate",
							signal,
						});
						await request(guarded, call);
						composition.closeCall(call);
					},
				],
				[
					"a request outside a call",
					["clock wallMs", "store write", "newId", "audit append", "refused"],
					() =>
						request(
							composition.wrap(recordingBroker([], [])),
							Object.freeze(Object.create(null)) as SiwcCall,
						),
				],
				["a refusal", [], () => credentials.refusal("UNAVAILABLE", 503, "backoff")],
				["a refresh failure", [], () => credentials.refreshFailure("temporary")],
				["settled", [], () => composition.settled()],
				["close", [], () => composition.close()],
				["the store after close", [], () => watched.tables()],
			];
			const did: [string, string[]][] = [["composing", calls.splice(0)]];
			for (const [label, , step] of steps) {
				const net = network();
				await net.run(async () => step()).catch(() => calls.push("refused"));
				await turn();
				const dialed = net.dialed.map(({ address }) => `dial ${address}`);
				did.push([label, [...calls.splice(0), ...net.resolved, ...dialed]]);
			}
			expect(did).toEqual([["composing", composing], ...steps.map(([label, own]) => [label, own])]);
		} finally {
			await watched.close();
		}
		const failing = await openComposeSeam();
		try {
			failing.adminOps.registerAdminOp(SIWC_CONNECT_KIND, unused);
			calls.length = 0;
			await composeRefused(failing.compose(noting(failing)));
			await turn();
			expect({ failed: calls }).toEqual({ failed: composing.slice(0, 4) });
		} finally {
			await failing.close();
		}
	});

	it("gives the sign-in a hint port that holds only signInHint and settled", async () => {
		listen();
		const original = vi.mocked(composeSiwcCredentials).getMockImplementation();
		if (original === undefined) throw new Error("dytest: no credentials recorder");
		const hinted: unknown[][] = [];
		const answers: unknown[] = [];
		const waits: unknown[] = [];
		vi.mocked(composeSiwcCredentials).mockImplementationOnce((hooks, deps) => {
			const made = original(hooks, deps);
			return Object.freeze({
				...made,
				signInHint: (...args: Parameters<SiwcCredentials["signInHint"]>) => {
					hinted.push(args);
					const answer = made.signInHint(...args);
					answers.push(answer);
					return answer;
				},
				settled: () => {
					const wait = made.settled();
					waits.push(wait);
					return wait;
				},
			});
		});
		const seam = await openComposedHub();
		try {
			const { hints } = signInDeps();
			const made = vi.mocked(composeSiwcCredentials).mock.results.at(-1)?.value as SiwcCredentials;
			const instance = seam.instances.signIn;
			const signal = new AbortController().signal;
			const first = hints.signInHint(instance, signal);
			const before = await first;
			const signed = await seam.grant(signInDeps().sink, { instance });
			const second = hints.signInHint(instance, signal);
			const after = await second;
			const wait = hints.settled();
			await wait;
			const methods: unknown[] = [hints.signInHint, hints.settled];
			expect({
				frozen: Object.isFrozen(hints),
				keys: Reflect.ownKeys(hints),
				prototype: Object.getPrototypeOf(hints) === Object.prototype,
				members: methods.map((method) =>
					Reflect.ownKeys(method as object)
						.map(String)
						.sort(),
				),
				credentials: Object.values(made).some((member) => methods.includes(member)),
				calls: hinted.map((args) => [args.length, args[0] === instance, args[1] === signal]),
				answers: [answers[0] === first, answers[1] === second],
				waits: [waits.length, waits[0] === wait],
				before,
				after: after?.clientId === signed.clientId,
			}).toEqual({
				frozen: true,
				keys: ["signInHint", "settled"],
				prototype: true,
				members: [
					["length", "name"],
					["length", "name"],
				],
				credentials: false,
				calls: [
					[2, true, true],
					[2, true, true],
				],
				answers: [true, true],
				waits: [1, true],
				before: null,
				after: true,
			});
		} finally {
			await seam.close();
		}
	});

	it("opens the approval window over its own instances, saved state and sign-in", async () => {
		listen();
		const seam = await openComposedHub();
		try {
			const { signIn: instance, apiKey } = seam.instances;
			await seam.grant(signInDeps().sink, { instance });
			const device = ulid();
			const app = {
				revoked: false,
				window: "sidecar",
				pairedEpoch: 2,
				confirmedEpoch: 2,
				epoch: 2,
			} as const;
			const window = seam.composition.approvalWindow({
				mode: "sidecar",
				device: (id) => (id === device ? app : undefined),
			});
			// A connect that ends before its listener opens, so the case needs no port.
			const id = ulid();
			const ended = new AbortController();
			ended.abort();
			const { connect, disconnect } = {
				connect: window.subjects["ai.credential-connect"],
				disconnect: window.subjects["ai.credential-disconnect"],
			};
			const op: SiwcAdminOp = {
				id,
				kind: SIWC_CONNECT_KIND,
				ids: [instance],
				approval: { device, approvedAt: 1, subject: { ...connect([instance], { device }) } },
			};
			const run = await seam.adminOps.adminOps.get(SIWC_CONNECT_KIND)?.(op, {
				signal: ended.signal,
			});
			const refusal = (work: () => unknown): unknown => {
				try {
					return work();
				} catch (error) {
					return (error as { code?: unknown }).code;
				}
			};
			const reviewed = { instance, name: "DYTEST plan", account: seam.row(instance)?.account };
			expect({
				done: await run?.done,
				frozen: Object.isFrozen(window) && Object.isFrozen(window.subjects),
				kinds: Object.keys(window.subjects),
				connect: connect([instance], { device }),
				disconnect: disconnect([instance], { device }),
				apiKey: refusal(() => connect([apiKey], { device })),
				other: refusal(() => connect([instance], { device: ulid() })),
				ended: window.authorization(id, device),
				unknown: window.authorization(ulid(), device),
			}).toEqual({
				done: expect.objectContaining({ ok: false, code: "SIGN_IN_FAILED" }),
				frozen: true,
				kinds: ["ai.credential-connect", "ai.credential-disconnect"],
				connect: { ...reviewed, flow: "hub", enablePlan: false },
				disconnect: reviewed,
				apiKey: "NOT_FOUND",
				other: "FORBIDDEN",
				ended: { status: 409, body: { code: "STALE" } },
				unknown: { status: 404, body: { code: "NOT_FOUND" } },
			});
		} finally {
			await seam.close();
		}
	});

	it("answers an instance's sign-in from its own lookup and namespace, with no transfer", async () => {
		listen();
		const seam = await openComposedHub();
		try {
			const { signIn: instance, apiKey } = seam.instances;
			await seam.grant(signInDeps().sink, { instance });
			const state = { signIn: "signed-in", planUsage: "on", notice: null };
			const account = seam.row(instance)?.account;
			const device = { kind: "device", admin: true, ownApp: false } as const;
			const { readState } = seam.composition;
			expect(readState({ instance, caller: { kind: "session" }, mode: "sidecar" })).toEqual({
				...state,
				account,
				path: null,
			});
			expect(readState({ instance, caller: device, mode: "sidecar" })).toMatchObject({
				path: "hub-app",
			});
			expect(readState({ instance, caller: device, mode: "service" })).toMatchObject({
				path: "cli",
			});
			for (const [ask, code] of [
				[{ instance: apiKey, caller: device, mode: "sidecar" }, "NOT_FOUND"],
				[{ instance, caller: { kind: "agent" }, mode: "sidecar" }, "FORBIDDEN"],
			] as const)
				expect(() => readState(ask as HubStateAsk)).toThrow(expect.objectContaining({ code }));
		} finally {
			await seam.close();
		}
	});

	it("builds one holder with the runtime list's constructor for each adapter call", async () => {
		listen();
		const seam = await openComposedHub();
		try {
			const mine = seam.holder;
			const made = seam.kinds.made;
			const first = made.length;
			const other = compose.default(seam.runtime);
			const theirs = other.credentialKinds as SeamKindRegistry;
			const registration = mine.kinds.get("siwc");
			const before = { kinds: [...theirs.kinds.keys()], calls: [...theirs.calls] };
			if (registration !== undefined)
				Reflect.apply(theirs.registerCredentialKind, theirs, [
					"siwc",
					Object.freeze({ ...registration }),
				]);
			expect({
				first,
				made: made.length,
				mine: made[0] === mine && seam.adapted.credentialKinds === mine,
				theirs: made[1] === theirs && theirs !== mine,
				calls: [...mine.calls],
				before,
				after: [...theirs.kinds.keys()],
				kept: mine.kinds.get("siwc") === registration && mine.kinds.size === 1,
				apart: theirs.kinds.get("siwc") !== registration,
			}).toEqual({
				first: 1,
				made: 2,
				mine: true,
				theirs: true,
				calls: ["registerCredentialKind siwc"],
				before: { kinds: [], calls: [] },
				after: ["siwc"],
				kept: true,
				apart: true,
			});
		} finally {
			await seam.close();
		}
	});

	it("closes the sign-in, then the credentials, once, and waits for both to settle", async () => {
		listen();
		const order: string[] = [];
		let hold: Promise<void> | undefined;
		let signInHold: Promise<void> | undefined;
		const signInOriginal = vi.mocked(createSiwcSignIn).getMockImplementation();
		const credentialsOriginal = vi.mocked(composeSiwcCredentials).getMockImplementation();
		if (signInOriginal === undefined || credentialsOriginal === undefined)
			throw new Error("dytest: no recorders");
		vi.mocked(composeSiwcCredentials).mockImplementationOnce((hooks, deps) => {
			const made = credentialsOriginal(hooks, deps);
			return Object.freeze({
				...made,
				close: async () => {
					order.push("credentials close");
					await made.close();
				},
				settled: async () => {
					order.push("credentials settled");
					await made.settled();
					await hold;
					await new Promise((resolve) => setImmediate(resolve));
					order.push("credentials settled done");
				},
			});
		});
		vi.mocked(createSiwcSignIn).mockImplementationOnce((deps) => {
			const made = signInOriginal(deps);
			return Object.freeze({
				...made,
				close: () => {
					order.push("sign-in close");
					made.close();
				},
				settled: async () => {
					order.push("sign-in settled");
					await made.settled();
					await signInHold;
				},
			});
		});
		const seam = await openComposeSeam();
		try {
			const facade = Object.freeze({
				wallMs: () => seam.clock.wallMs(),
				monotonicMs: () => seam.clock.monotonicMs(),
				after: (ms: number, signal?: AbortSignal) => seam.clock.after(ms, signal),
			});
			const composition = await seam.compose(seam.seamContext({ clock: { value: facade } }));
			const front = await seam.authFront();
			const instance = seam.instances.signIn;
			const { createHook } = await import("node:async_hooks");
			const { getCallSites } = await import("node:util");
			const slash = (name: string): string => name.replaceAll("\\", "/");
			const runner = (name: string): boolean =>
				slash(name).includes("/node_modules/vitest/") ||
				slash(name).includes("/node_modules/@vitest/");
			const probe = { sites: () => getCallSites(200) };
			const calibrating = vi.spyOn(probe, "sites");
			let calibration: ReturnType<typeof getCallSites> = [];
			try {
				calibration = probe.sites();
			} finally {
				calibrating.mockRestore();
			}
			const body = calibration.findIndex(
				(site, at) => at > 0 && site.scriptName === calibration[0]?.scriptName,
			);
			const wrapper = calibration.slice(1, Math.max(body, 1)).map((site) => site.scriptName);
			const wrapperFiles = new Set(wrapper);
			let own = false;
			const inits: string[] = [];
			const judged = (type: string): string | undefined => {
				try {
					const sites = getCallSites(200);
					let at = 0;
					while (at < sites.length && sites[at]?.scriptName !== "node:internal/async_hooks") at++;
					while (at < sites.length && sites[at]?.scriptName === "node:internal/async_hooks") at++;
					const frame = sites.slice(at).find((site) => !site.scriptName.startsWith("node:"));
					if (
						frame !== undefined &&
						runner(frame.scriptName) &&
						!slash(frame.scriptName).includes("/node_modules/@vitest/spy/") &&
						!wrapperFiles.has(frame.scriptName)
					)
						return undefined;
					return `${type} ${frame === undefined ? "with no frame" : `${frame.scriptName}:${frame.lineNumber}`}`;
				} catch {
					return `${type} unread`;
				}
			};
			const counted = new Set([
				"Timeout",
				"Immediate",
				"TCPWRAP",
				"TCPCONNECTWRAP",
				"TLSWRAP",
				"PIPEWRAP",
				"PIPECONNECTWRAP",
				"TCPSERVERWRAP",
				"PIPESERVERWRAP",
				"UDPWRAP",
				"UDPSENDWRAP",
				"DNSCHANNEL",
				"GETADDRINFOREQWRAP",
				"GETNAMEINFOREQWRAP",
				"QUERYWRAP",
				"HTTPCLIENTREQUEST",
			]);
			const hook = createHook({
				init(_id, type) {
					if (own || !counted.has(type)) return;
					const seen = judged(type);
					if (seen !== undefined) inits.push(seen);
				},
			});
			const kept: { readonly seen: string; readonly resource: object }[] = [];
			type LeftOut = {
				readonly callback: unknown;
				readonly files: string[];
				readonly frames: string[];
				readonly duration: number;
				readonly unrefd: boolean;
			};
			const left: (LeftOut & { readonly resource: object })[] = [];
			const dateCache = (resource: object): LeftOut | undefined => {
				try {
					const callback = (
						Reflect.get(resource, "_onTimeout") as { readonly name?: unknown } | null
					)?.name;
					if (callback !== "resetCache") return undefined;
					const sites = getCallSites(200);
					const date = sites.findIndex(
						(site) => site.scriptName === "node:internal/http" && site.functionName === "utcDate",
					);
					if (date < 0) return undefined;
					let at = date + 1;
					while (at < sites.length && sites[at]?.scriptName === "node:internal/http") at++;
					const writer = sites[at];
					if (
						writer?.scriptName !== "node:_http_outgoing" ||
						writer.functionName !== "_storeHeader"
					)
						return undefined;
					let from = 0;
					while (from < sites.length && sites[from]?.scriptName !== "node:internal/async_hooks")
						from++;
					while (from < sites.length && sites[from]?.scriptName === "node:internal/async_hooks")
						from++;
					const frames = sites.slice(from, date).map((site) => site.scriptName);
					const duration: unknown = Reflect.get(resource, "_idleTimeout");
					const hasRef: unknown = Reflect.get(resource, "hasRef");
					const unrefd =
						typeof hasRef === "function" && Reflect.apply(hasRef, resource, []) === false;
					if (
						!frames.every((name) => name.startsWith("node:")) ||
						typeof duration !== "number" ||
						duration > 1_000 ||
						!unrefd
					)
						return undefined;
					return {
						callback,
						files: [...new Set(sites.slice(from).map((site) => site.scriptName))],
						frames,
						duration,
						unrefd,
					};
				} catch {
					return undefined;
				}
			};
			const keep = createHook({
				init(_id, type, _trigger, resource: object) {
					if (own || (type !== "Timeout" && type !== "Immediate")) return;
					const seen = judged(type);
					if (seen === undefined) return;
					const cached = type === "Timeout" ? dateCache(resource) : undefined;
					if (cached !== undefined) left.push({ ...cached, resource });
					else kept.push({ seen, resource });
				},
			});
			const alive = (): string[] =>
				kept
					.filter(({ resource }) => Reflect.get(resource, "_destroyed") !== true)
					.map(({ seen }) => seen);
			const clockAt = (): number[] => [seam.clock.waits.length, seam.clock.pending()];
			const sockets = (): number =>
				process.getActiveResourcesInfo().filter((name) => name === "TCPSocketWrap").length;
			const quiet = async (label: string): Promise<number> => {
				const began = performance.now();
				while (performance.now() - began < 5_000) {
					if (sockets() === 0) {
						own = true;
						const soon = new Promise((resolve) => setImmediate(resolve));
						own = false;
						await soon;
						own = true;
						const later = new Promise((resolve) => setTimeout(resolve, 0));
						own = false;
						await later;
						if (sockets() === 0) return 0;
					} else {
						own = true;
						const turn = new Promise((resolve) => setTimeout(resolve, 2));
						own = false;
						await turn;
					}
				}
				const left = sockets();
				expect({ drained: label, sockets: left }).toEqual({ drained: label, sockets: 0 });
				return left;
			};
			const clocks: [string, number[]][] = [["before the grant", clockAt()]];
			const keeps: [string, string[]][] = [];
			keep.enable();
			try {
				const signed = await seam.grant(signInDeps().sink, { instance });
				clocks.push(["after the grant", clockAt()]);
				await seam.grant(signInDeps().sink, { instance: ulid(), expiresIn: 60 });
				clocks.push(["after the short grant", clockAt()]);
				const drained: number[] = [];
				const holds: Record<string, unknown>[] = [];
				const holding = async (label: string): Promise<void> => {
					let release = (): void => undefined;
					const gate = new Promise<void>((resolve) => {
						release = () => resolve();
					});
					if (label === "the sign-in's hold") signInHold = gate;
					else hold = gate;
					const states: string[] = [];
					const settling: Promise<void>[] = [];
					const settle = (): void => {
						const at = states.push("pending") - 1;
						settling.push(
							composition.settled().then(
								() => {
									states[at] = "resolved";
								},
								() => {
									states[at] = "rejected";
								},
							),
						);
					};
					let reread = (): Record<string, unknown> => ({ unread: true });
					try {
						drained.push(await quiet(label));
						const sent = front.requests.length;
						const net = network();
						reread = () => ({
							sent: front.requests.length - sent,
							resolved: [...net.resolved],
							dialed: net.dialed.length,
						});
						hook.enable();
						try {
							await net.run(async () => {
								settle();
								if (label === "the first hold") {
									own = true;
									const between = new Promise((resolve) => setImmediate(resolve));
									own = false;
									await between;
									settle();
								}
								own = true;
								const soon = new Promise((resolve) => setImmediate(resolve));
								own = false;
								await soon;
								seam.clock.advance(15_000);
								if (label === "the second hold") {
									seam.callVault(false);
									try {
										Reflect.apply(
											credentialDeps().vault.describeInTransaction,
											credentialDeps().vault,
											[],
										);
									} finally {
										seam.callVault(true);
									}
									seam.store.write(() => undefined);
									credentialDeps().instances.describe(instance);
									signInDeps().instances.describe(instance);
								}
								own = true;
								const later = new Promise((resolve) => setTimeout(resolve, 0));
								own = false;
								await later;
							});
							holds.push({
								hold: label,
								held: [...states],
								sent: front.requests.length - sent,
								resolved: [...net.resolved],
								dialed: net.dialed.length,
								inits: inits.splice(0),
							});
							clocks.push([label, clockAt()]);
							keeps.push([label, alive()]);
						} finally {
							hook.disable();
						}
					} finally {
						release();
						hold = undefined;
						signInHold = undefined;
					}
					await Promise.all(settling);
					holds.push({ again: label, ...reread() });
					holds.push({ released: label, after: [...states] });
				};
				await holding("the first hold");
				await holding("the second hold");
				await holding("the sign-in's hold");
				const quietHold = (label: string, calls: number) => ({
					hold: label,
					held: Array.from({ length: calls }, () => "pending"),
					sent: 0,
					resolved: [],
					dialed: 0,
					inits: [],
				});
				expect({
					holds,
					drained,
					calibrated: wrapper.length > 0 && wrapper.every(runner),
				}).toEqual({
					holds: [
						quietHold("the first hold", 2),
						{ again: "the first hold", sent: 0, resolved: [], dialed: 0 },
						{ released: "the first hold", after: ["resolved", "resolved"] },
						quietHold("the second hold", 1),
						{ again: "the second hold", sent: 0, resolved: [], dialed: 0 },
						{ released: "the second hold", after: ["resolved"] },
						quietHold("the sign-in's hold", 1),
						{ again: "the sign-in's hold", sent: 0, resolved: [], dialed: 0 },
						{ released: "the sign-in's hold", after: ["resolved"] },
					],
					drained: [0, 0, 0],
					calibrated: true,
				});
				order.length = 0;
				const closing = composition.close();
				const again = composition.close();
				await closing;
				order.push("closed");
				await again;
				clocks.push(["after close", clockAt()]);
				keeps.push(["after close", alive()]);
				const closedOrder = [
					"sign-in close",
					"credentials close",
					"sign-in settled",
					"credentials settled",
					"credentials settled done",
					"closed",
				];
				expect({ order: [...order], same: closing === again }).toEqual({
					order: closedOrder,
					same: true,
				});
				const sent = front.requests.length;
				const net = network();
				const connect = await net.run(() => runOp(seam.adminOps, SIWC_CONNECT_KIND, instance));
				const started: unknown = await signInMade()
					.start({ op: ulid(), instance, actor: { kind: "cli", id: null } })
					.then(
						() => "started",
						(error: unknown) => error,
					);
				const disconnect = await net.run(() => runOp(seam.adminOps, DISCONNECT, instance));
				let used = 0;
				const token: unknown = await net
					.run(() =>
						seam.holder.kinds
							.get("siwc")
							?.token(
								signed.reference,
								planBinding(instance),
								new AbortController().signal,
								async () => {
									used++;
									return "dytest used";
								},
							),
					)
					?.then(
						() => "used",
						(reason: unknown) => reason,
					);
				clocks.push(["at the end", clockAt()]);
				keeps.push(["at the end", alive()]);
				own = true;
				const edge = new Promise((resolve) => setTimeout(resolve, 1_100 - (Date.now() % 1_000)));
				own = false;
				await edge;
				expect({
					order,
					same: closing === again,
					connect: connect?.done,
					started:
						started instanceof SiwcSignInError
							? [started.code, (started.facts as { detail?: unknown }).detail]
							: started,
					disconnect: disconnect?.done,
					token: token instanceof CredentialRefusal ? [token.code, token.status] : token,
					used,
					sent: front.requests.length - sent,
					resolved: [...net.resolved],
					dialed: net.dialed.length,
					clocks,
					keeps,
					left: left.map(({ callback, files, frames, duration, unrefd, resource }) => ({
						callback,
						files,
						frames,
						duration,
						unrefd,
						destroyed: Object.getOwnPropertyDescriptor(resource, "_destroyed")?.value === true,
					})),
				}).toEqual({
					order: closedOrder,
					same: true,
					connect: {
						ok: false,
						code: "SIGN_IN_FAILED",
						notices: ["The sign-in failed. Nothing was kept."],
					},
					started: ["SIGN_IN_FAILED", "closed"],
					disconnect: {
						ok: false,
						code: "DISCONNECT_FAILED",
						notices: [SIWC_DISCONNECT_LINES.notRun],
					},
					token: ["UNAVAILABLE", 503],
					used: 0,
					sent: 0,
					resolved: [],
					dialed: 0,
					clocks: [
						["before the grant", [0, 0]],
						["after the grant", [0, 0]],
						["after the short grant", [0, 0]],
						["the first hold", [0, 0]],
						["the second hold", [0, 0]],
						["the sign-in's hold", [0, 0]],
						["after close", [0, 0]],
						["at the end", [0, 0]],
					],
					keeps: [
						["the first hold", []],
						["the second hold", []],
						["the sign-in's hold", []],
						["after close", []],
						["at the end", []],
					],
					left: left.map(({ frames, duration }) => ({
						callback: "resetCache",
						files: expect.arrayContaining(["node:internal/http", "node:_http_outgoing"]),
						frames: frames.map(() => expect.stringMatching(/^node:/)),
						duration: Math.min(duration, 1_000),
						unrefd: true,
						destroyed: true,
					})),
				});
			} finally {
				keep.disable();
			}
		} finally {
			await seam.close();
		}
		// Asked while close() runs and once it has ended: settled() waits for both services each time,
		// close() closes them once, and neither gives anything back.
		const asked: string[] = [];
		const gate = Promise.withResolvers<void>();
		const gated = <T extends SiwcCredentials | SiwcSignIn>(name: string, made: T): T => ({
			...made,
			close: () => {
				asked.push(`${name} close`);
				return made.close();
			},
			settled: async () => {
				asked.push(`${name} settled`);
				await gate.promise;
				await made.settled();
			},
		});
		vi.mocked(composeSiwcCredentials).mockImplementationOnce((hooks, deps) =>
			gated("credentials", credentialsOriginal(hooks, deps)),
		);
		vi.mocked(createSiwcSignIn).mockImplementationOnce((deps) =>
			gated("sign-in", signInOriginal(deps)),
		);
		const held = await openComposedHub();
		try {
			const { composition } = held;
			const states: Record<string, string> = {};
			const ask = (name: string, work: Promise<unknown>): void => {
				states[name] = "waiting";
				void work.then(
					(value) => {
						states[name] = value === undefined ? "nothing" : "a value";
					},
					() => {
						states[name] = "refused";
					},
				);
			};
			const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
			ask("close", composition.close());
			ask("close, meanwhile", composition.close());
			ask("settled, meanwhile", composition.settled());
			await turn();
			const meanwhile = { ...states };
			gate.resolve();
			await turn();
			ask("close, afterwards", composition.close());
			ask("settled, afterwards", composition.settled());
			await turn();
			expect({ meanwhile, states, asked }).toEqual({
				meanwhile: {
					close: "waiting",
					"close, meanwhile": "waiting",
					"settled, meanwhile": "waiting",
				},
				states: {
					close: "nothing",
					"close, meanwhile": "nothing",
					"settled, meanwhile": "nothing",
					"close, afterwards": "nothing",
					"settled, afterwards": "nothing",
				},
				asked: [
					"sign-in close",
					"credentials close",
					"sign-in settled",
					"sign-in settled",
					"credentials settled",
					"credentials settled",
					"sign-in settled",
					"credentials settled",
				],
			});
		} finally {
			gate.resolve();
			await held.close();
		}
	});

	it("keeps two compositions' holders, vaults and gates apart in one process", async () => {
		listen();
		const shared = ulid();
		const table = new Map([[shared, Object.freeze({ name: "DYTEST plan", auth: SIGN_IN_AUTH })]]);
		const lookup = (instance: string) => table.get(instance);
		const a = await openComposedHub({ lookup });
		let b: ComposeSeam | undefined;
		try {
			const sinkA = signInDeps().sink;
			const gateA = credentialDeps().gate;
			const signInGateA = signInDeps().gate;
			const other = await openComposedHub({ lookup });
			b = other;
			const sinkB = signInDeps().sink;
			const gateB = credentialDeps().gate;
			const signedA = await a.grant(sinkA, { instance: shared });
			const signedB = await other.grant(sinkB, { instance: shared });
			const registrationA = a.holder.kinds.get("siwc");
			const registrationB = other.holder.kinds.get("siwc");
			const callsB = other.vaultCalls.length;
			const callsA = a.vaultCalls.length;
			const net = network();
			const signal = new AbortController().signal;
			const use = (reference: string) =>
				net
					.run(() =>
						registrationA?.token(reference, planBinding(shared), signal, async () => "dytest used"),
					)
					?.then(
						(value) => value,
						(reason: unknown) => (reason instanceof CredentialRefusal ? "refused" : reason),
					);
			const own = await use(signedA.reference);
			const readA = a.vaultCalls.length - callsA;
			const theirs = await use(signedB.reference);
			const touchedB = other.vaultCalls.length - callsB;
			const busy = gateA.enter(shared, "sign-in");
			const free = gateB.enter(shared, "sign-in");
			free?.();
			const disconnectA = await net.run(() => runOp(a.adminOps, DISCONNECT, shared));
			busy?.();
			const frontB = await other.authFront();
			const disconnectB = await frontB.net(() => runOp(other.adminOps, DISCONNECT, shared));
			expect({
				holders: a.holder !== other.holder && registrationA !== registrationB,
				own,
				readA: readA > 0,
				theirs,
				touchedB,
				gates: [gateA === signInGateA, gateA !== gateB],
				busy: typeof busy,
				free: typeof free,
				disconnectA: disconnectA?.done,
				disconnectB: disconnectB?.done,
				resolved: [...net.resolved],
				dialed: net.dialed.length,
			}).toEqual({
				holders: true,
				own: "dytest used",
				readA: true,
				theirs: "refused",
				touchedB: 0,
				gates: [true, true],
				busy: "function",
				free: "function",
				disconnectA: { ok: false, code: "SIGN_IN_BUSY", notices: [SIWC_BUSY_LINE] },
				disconnectB: { ok: true, ownerAction: false, notices: [SIWC_DISCONNECT_LINES.confirmed] },
				resolved: [],
				dialed: 0,
			});
			// Each one's close() ends its own sign-in and credentials, and no composition ends another's.
			const stranger = ulid();
			const answers = async (seam: ComposeSeam): Promise<unknown[]> => {
				const codes: unknown[] = [];
				for (const kind of [SIWC_CONNECT_KIND, DISCONNECT]) {
					const ran = await net.run(() => runOp(seam.adminOps, kind, stranger));
					codes.push(ran?.done.ok === false ? ran.done.code : ran);
				}
				return codes;
			};
			const both = async (): Promise<unknown[]> => [await answers(a), await answers(other)];
			const composed = await both();
			await a.composition.close();
			const closedA = await both();
			await other.composition.close();
			const open = ["INSTANCE_UNKNOWN", "NOT_FOUND"];
			const closed = ["SIGN_IN_FAILED", "DISCONNECT_FAILED"];
			expect({ composed, closedA, closedB: await both() }).toEqual({
				composed: [open, open],
				closedA: [closed, open],
				closedB: [closed, closed],
			});
		} finally {
			await b?.close();
			await a.close();
		}
	});

	it("lets a plan request through only inside its own call, and refuses one without the guard at verify", async () => {
		listen();
		const seam = await openComposedHub();
		try {
			const { composition } = seam;
			const plan = seam.instances.signIn;
			const signal = new AbortController().signal;
			const { candidate } = planRequest();
			const native = nativeBinding();
			const sent: unknown[][] = [];
			const streamed: unknown[][] = [];
			const guarded = composition.wrap(recordingBroker(sent, streamed));
			const attempt = (call: SiwcCall, owner: string) =>
				guarded.execute(call, candidate, native, REFERENCE, siwcBinding(owner), signal).then(
					() => "passed",
					(error: unknown) => (error instanceof ProviderHttpError ? "refused" : "thrown"),
				);
			const call = composition.beginCall({
				instance: plan,
				operation: "ai_draft_generate",
				signal,
			});
			const other = await attempt(call, seam.instances.apiKey);
			const first = await attempt(call, plan);
			const second = await attempt(call, plan);
			composition.closeCall(call);
			const closed = await attempt(call, plan);
			const outside = await attempt(Object.freeze(Object.create(null)) as SiwcCall, plan);
			const shut = composition.beginCall({
				instance: plan,
				operation: "ai_draft_generate",
				signal,
			});
			composition.closeCall(shut);
			const ended = await attempt(shut, plan);
			expect({ other, first, second, closed, outside, ended, sent: sent.length }).toEqual({
				other: "refused",
				first: "passed",
				second: "refused",
				closed: "refused",
				outside: "refused",
				ended: "refused",
				sent: 1,
			});
			const keyed = Object.freeze({
				ownerKind: "provider",
				ownerId: plan,
				kind: "provider-key",
			}) as CredentialBinding;
			const held = seam.brokerVault();
			const policy = Object.freeze({ deniedAddresses: [], deniedPorts: [] });
			const host = new URL(SIWC_RESPONSES_URL).hostname;
			const measure = async (send: () => Promise<unknown>) => {
				const net = network();
				const reads = vaultReads.count;
				const outcome = await net.run(send).then(
					() => "passed",
					(error: unknown) => (error instanceof ProviderHttpError ? "refused" : "thrown"),
				);
				return {
					outcome,
					resolved: [...net.resolved],
					dialed: net.dialed.length,
					reads: vaultReads.count - reads,
				};
			};
			const real = createProviderHttpBroker({
				registry: composition.registry,
				vault: held.vault,
				networkPolicy: policy,
			});
			const denials: SiwcDenial[] = [];
			const parts = compose.siwcPlanParts(hub(), (denial) => {
				denials.push(denial);
			});
			const bare = createProviderHttpBroker({
				registry: parts.registry,
				vault: held.vault,
				networkPolicy: policy,
			});
			try {
				const wrapped = await measure(() =>
					composition
						.wrap(real)
						.execute(
							Object.freeze(Object.create(null)) as SiwcCall,
							candidate,
							native,
							held.reference,
							keyed,
							signal,
						),
				);
				const unwrapped = await measure(() =>
					real.execute(SIWC_PROFILE, candidate, native, held.reference, keyed, signal),
				);
				const recorded = await measure(() =>
					bare.execute(SIWC_PROFILE, candidate, native, held.reference, keyed, signal),
				);
				expect({ wrapped, unwrapped, recorded, denials }).toEqual({
					wrapped: { outcome: "refused", resolved: [], dialed: 0, reads: 0 },
					unwrapped: { outcome: "refused", resolved: [host], dialed: 0, reads: 0 },
					recorded: { outcome: "refused", resolved: [host], dialed: 0, reads: 0 },
					denials: [{ instance: null, operation: null, problems: [OUTSIDE] }],
				});
				const built = vi.mocked(createSiwcBroker).mock.results.at(0)?.value as
					| SiwcBroker
					| undefined;
				expect({
					begin: composition.beginCall === built?.beginSiwcCall,
					close: composition.closeCall === built?.closeSiwcCall,
				}).toEqual({ begin: true, close: true });
				const body = built?.siwcDraftBody({ model: native.draft.model }, native.draft);
				const valid = {
					method: "POST",
					url: SIWC_RESPONSES_URL,
					headers: [
						["content-type", "application/json"],
						["authorization", "Bearer brokered"],
					],
					body: new TextEncoder().encode(canonicalize(body)),
				};
				const owned = composition.beginCall({
					instance: held.binding.ownerId,
					operation: "ai_draft_generate",
					signal,
				});
				const planned = await measure(() =>
					composition
						.wrap(real)
						.execute(owned, valid, native, held.reference, held.binding, signal),
				);
				composition.closeCall(owned);
				expect(planned).toEqual({ outcome: "refused", resolved: [host], dialed: 1, reads: 1 });
			} finally {
				real.close();
				bare.close();
			}
		} finally {
			await seam.close();
		}
	});

	it("records each refused request by its instance alone, and no request an outage ended", async () => {
		listen();
		const seam = await openComposedHub();
		try {
			const { composition } = seam;
			const plan = seam.instances.signIn;
			const signal = new AbortController().signal;
			const { candidate, binding } = planRequest();
			const native = nativeBinding();
			const held = seam.brokerVault();
			const real = createProviderHttpBroker({
				registry: composition.registry,
				vault: held.vault,
				networkPolicy: { deniedAddresses: [], deniedPorts: [] },
			});
			const keyed = Object.freeze({
				ownerKind: "provider",
				ownerId: plan,
				kind: "provider-key",
			}) as CredentialBinding;
			const unknown = Object.freeze(Object.create(null)) as SiwcCall;
			const begin = (instance: string) =>
				composition.beginCall({ instance, operation: "ai_draft_generate", signal });
			const kept: unknown[] = [];
			const attempt = async (label: string, work: () => unknown) => {
				const [all, denied] = [auditRows(seam.store).count, denialRows(seam.store).length];
				const outcome = await Promise.resolve()
					.then(work)
					.then(
						() => "passed",
						(error: unknown) =>
							error instanceof ProviderHttpError || error instanceof AiVerificationError
								? "refused"
								: "thrown",
					);
				const rows = denialRows(seam.store).slice(denied);
				kept.push({
					label,
					outcome,
					rows,
					others: auditRows(seam.store).count - all - rows.length,
				});
			};
			const sent: unknown[][] = [];
			const guarded = composition.wrap(recordingBroker(sent, []));
			const send = (call: SiwcCall, owner: string) =>
				guarded.execute(call, candidate, native, REFERENCE, siwcBinding(owner), signal);
			const call = begin(plan);
			await attempt("another instance's binding", () => send(call, seam.instances.apiKey));
			await send(call, plan);
			await attempt("a second request", () => send(call, plan));
			composition.closeCall(call);
			await attempt("after its call", () => send(call, plan));
			await attempt("outside any call", () => send(unknown, plan));
			const net = network();
			await attempt("without the guard, at verify", () =>
				net.run(() => real.execute(SIWC_PROFILE, candidate, native, held.reference, keyed, signal)),
			);
			await attempt("a verify outside any call", () =>
				verifyAiRequest(composition.registry, SIWC_PROFILE, candidate, binding),
			);
			const built = vi.mocked(createSiwcBroker).mock.results.at(0)?.value as SiwcBroker | undefined;
			const valid = {
				...candidate,
				headers: [...candidate.headers, ["authorization", "Bearer brokered"]],
				body: new TextEncoder().encode(
					canonicalize(built?.siwcDraftBody({ model: native.draft.model }, native.draft)),
				),
			};
			const owned = (label: string) => {
				const running = begin(held.binding.ownerId);
				return attempt(label, () =>
					net.run(() =>
						composition
							.wrap(real)
							.execute(running, valid, native, held.reference, held.binding, signal),
					),
				).finally(() => composition.closeCall(running));
			};
			await owned("a refused connection");
			real.close();
			await owned("a closed broker");
			const at = seam.clock.wallMs();
			const told = { at, actor: { kind: "plugin", id: plan }, refs: { instance: plan } };
			const untold = { at, actor: { kind: "hub", id: null }, refs: {} };
			const left = (label: string, ...rows: unknown[]) => ({
				label,
				outcome: "refused",
				rows,
				others: 0,
			});
			expect({ sent: sent.length, dialed: net.dialed.length, kept }).toEqual({
				sent: 1,
				dialed: 1,
				kept: [
					left("another instance's binding", told),
					left("a second request", told),
					left("after its call", told),
					left("outside any call", untold),
					left("without the guard, at verify", untold),
					left("a verify outside any call", untold),
					left("a refused connection"),
					left("a closed broker"),
				],
			});
		} finally {
			await seam.close();
		}
	});

	it("records a plan request to another host or path, or one it can't read, and dials nothing for it", async () => {
		listen();
		const seam = await openComposedHub();
		try {
			const { composition } = seam;
			const signal = new AbortController().signal;
			const native = nativeBinding();
			const held = seam.brokerVault();
			const instance = held.binding.ownerId;
			const real = createProviderHttpBroker({
				registry: composition.registry,
				vault: held.vault,
				networkPolicy: { deniedAddresses: [], deniedPorts: [] },
			});
			const guarded = composition.wrap(real);
			const built = vi.mocked(createSiwcBroker).mock.results.at(0)?.value as SiwcBroker | undefined;
			const bytes = (text: string) => new TextEncoder().encode(text);
			const bearer = ["authorization", "Bearer brokered"];
			const draft = {
				method: "POST",
				url: SIWC_RESPONSES_URL,
				headers: [["content-type", "application/json"], bearer],
				body: bytes(
					canonicalize(built?.siwcDraftBody({ model: native.draft.model }, native.draft)),
				),
			};
			const list = {
				method: "GET",
				url: SIWC_MODELS_URL,
				headers: [["accept", "application/json"], bearer],
			};
			const kept: unknown[] = [];
			const net = network();
			const reads = vaultReads.count;
			const attempt = async (label: string, request: object, listing = false) => {
				const [all, denied] = [auditRows(seam.store).count, denialRows(seam.store).length];
				const names = net.resolved.length;
				const operation = listing ? "ai_models_list" : "ai_draft_generate";
				const binding = listing
					? {
							operation,
							configuration: { profile: SIWC_PROFILE, endpoint: "https://api.openai.com/v1" },
							input: {},
						}
					: native;
				const call = composition.beginCall({ instance, operation, signal });
				const outcome = await net
					.run(() => guarded.execute(call, request, binding, held.reference, held.binding, signal))
					.then(
						() => "passed",
						(error: unknown) => (error instanceof ProviderHttpError ? "refused" : "thrown"),
					);
				composition.closeCall(call);
				const rows = denialRows(seam.store).slice(denied);
				kept.push({
					label,
					outcome,
					rows,
					others: auditRows(seam.store).count - all - rows.length,
					resolved: net.resolved.slice(names),
				});
			};
			const elsewhere = "https://api.dytest.example/v1";
			await attempt("another host", { ...draft, url: `${elsewhere}/responses` });
			await attempt("another path", { ...draft, url: `${SIWC_RESPONSES_URL}/resp_dytest` });
			await attempt("another method", { ...draft, method: "DELETE" });
			await attempt("an added query", { ...draft, url: `${SIWC_RESPONSES_URL}?dytest=1` });
			await attempt("a repeated header", { ...draft, headers: [...draft.headers, bearer] });
			await attempt("a body that isn't JSON", { ...draft, body: bytes("dytest") });
			await attempt("a list from another host", { ...list, url: `${elsewhere}/models` }, true);
			await attempt("a list by another path", { ...list, url: `${SIWC_MODELS_URL}/dytest` }, true);
			await attempt("a list by another method", { ...list, method: "POST" }, true);
			await attempt("a list with a body", { ...list, body: bytes("{}") }, true);
			real.close();
			await attempt("a draft at a closed broker", draft);
			await attempt("a list at a closed broker", list, true);
			const told = {
				at: seam.clock.wallMs(),
				actor: { kind: "plugin", id: instance },
				refs: { instance },
			};
			const left = (label: string, rows: unknown[] = [told], resolved: string[] = []) => ({
				label,
				outcome: "refused",
				rows,
				others: 0,
				resolved,
			});
			expect({ dialed: net.dialed, reads: vaultReads.count - reads, kept }).toEqual({
				dialed: [],
				reads: 0,
				kept: [
					left("another host"),
					left("another path"),
					left("another method"),
					left("an added query"),
					left("a repeated header"),
					// Only its body is wrong, and the broker looks up the host before it has that read.
					left("a body that isn't JSON", [told], ["api.openai.com"]),
					left("a list from another host"),
					left("a list by another path"),
					left("a list by another method"),
					left("a list with a body"),
					left("a draft at a closed broker", []),
					left("a list at a closed broker", []),
				],
			});
		} finally {
			await seam.close();
		}
	});

	it("disconnects a signed-in row with one revocation at the auth fake", async () => {
		listen();
		const seam = await openComposedHub();
		try {
			const instance = seam.instances.signIn;
			const signed = await seam.grant(signInDeps().sink, { instance });
			const front = await seam.authFront();
			const before = front.requests.length;
			const ran = await front.net(() => runOp(seam.adminOps, DISCONNECT, instance));
			await seam.composition.settled();
			const row = seam.row(instance);
			const kept = seam.vault.peek(signed.reference);
			expect({
				done: ran?.done,
				revocations: front.requests
					.slice(before)
					.filter(({ target }) => target === SIWC_AUTH_PATHS.revocation).length,
				row: row && { signIn: row.signIn, credential: row.credential },
				vault: kept && { status: kept.status, value: kept.value },
			}).toEqual({
				done: { ok: true, ownerAction: false, notices: [SIWC_DISCONNECT_LINES.confirmed] },
				revocations: 1,
				row: { signIn: "signed-out", credential: null },
				vault: { status: "disconnected", value: null },
			});
		} finally {
			await seam.close();
		}
	});

	it("serves the bearer from the hub's own vault and runs both handlers on its admin-op runner, only with the PIN", async () => {
		listen();
		const native = await fixture();
		const { store, audit, registry: devices, pins } = native;
		const ops = createAdminOps({ store, audit, devices, pins });
		const seam = await openComposeSeam();
		const kinds = seam.adapted.credentialKinds;
		const vault = new CredentialVault(seam.store, seam.audit, seam.key, seam.clock, kinds);
		try {
			await bootstrap(native);
			await seam.compose(
				seam.seamContext({ adminOps: { value: ops.registry }, vault: { value: vault } }),
			);
			const { signIn, apiKey } = seam.instances;
			const signed = await seam.grant(signInDeps().sink, { instance: signIn });
			const front = await seam.authFront();
			const run = async (kind: string, instance: string, pin?: string) => {
				const before = front.requests.length;
				const result = await front.net(() =>
					runCliAdminOp(ops, { kind, ids: [instance], ...(pin !== undefined && { pin }) }),
				);
				return [
					result,
					front.requests.slice(before).map(({ target }) => target),
					seam.vault.peek(signed.reference)?.status,
				];
			};
			const bearer = async (): Promise<unknown> => {
				const kind = findProfileCredentialKind(kinds, SIWC_PROFILE);
				const { signal } = new AbortController();
				try {
					return await kind?.token(
						signed.reference,
						planBinding(signIn),
						signal,
						async (value) => value,
					);
				} catch (error) {
					return readCredentialRefusal(error);
				}
			};
			const refused = (code: string, ...notices: string[]) => ({ ok: false, code, notices });
			expect({
				bearer: await bearer(),
				missing: await run(DISCONNECT, signIn),
				wrong: await run(DISCONNECT, signIn, "000000"),
				connect: await run(SIWC_CONNECT_KIND, apiKey, PIN),
				disconnect: await run(DISCONNECT, signIn, PIN),
				again: await run(DISCONNECT, signIn, PIN),
				after: await bearer(),
				recorded: auditActions(native).filter((action) => action.startsWith("admin.")),
			}).toEqual({
				bearer: signed.accessToken,
				missing: [refused("PIN_REQUIRED"), [], "active"],
				wrong: [refused("PIN_INVALID"), [], "active"],
				connect: [refused("INSTANCE_UNKNOWN", SIWC_NOT_SIWC_LINE), [], "active"],
				disconnect: [
					{ ok: true, ownerAction: false, notices: [SIWC_DISCONNECT_LINES.confirmed] },
					[SIWC_AUTH_PATHS.revocation, SIWC_AUTH_PATHS.token],
					"disconnected",
				],
				again: [
					{ ok: true, ownerAction: false, notices: [SIWC_DISCONNECT_LINES.none] },
					[],
					"disconnected",
				],
				after: { code: "REAUTH_REQUIRED", recovery: "reauth", status: 401 },
				recorded: [
					"admin.ai.credential_connect.approved",
					"admin.ai.credential_connect.failed",
					"admin.ai.credential_disconnect.approved",
					"admin.ai.credential_disconnect.completed",
					"admin.ai.credential_disconnect.approved",
					"admin.ai.credential_disconnect.completed",
				],
			});
			await seam.composition?.close();
			expect(await run(DISCONNECT, signIn, PIN)).toEqual([
				refused("DISCONNECT_FAILED", SIWC_DISCONNECT_LINES.notRun),
				[],
				"disconnected",
			]);
		} finally {
			await ops.close();
			await seam.close();
			vault.destroy();
			await closeFixture(native);
		}
	});

	it("the built-in profiles verify the same through the composed registry", async () => {
		listen();
		const seam = await openComposedHub();
		try {
			const draft = {
				model: "model-2026-01",
				system: "DYTEST-system",
				prompt: "DYTEST-prompt",
				contextIds: ["c1"],
			};
			const table = [
				{
					profile: "messages-api-v1",
					endpoint: "https://api.anthropic.com/v1/messages",
					settings: {
						kind: "messages",
						effort: "medium",
						maxTokens: 16_000,
						stream: "omit",
						fallback: false,
					},
					headers: [
						["content-type", "application/json"],
						["anthropic-version", "2023-06-01"],
						["x-api-key", "brokered"],
					],
					body: {
						model: draft.model,
						system: draft.system,
						messages: [{ role: "user", content: draft.prompt }],
						max_tokens: 16_000,
						output_config: {
							effort: "medium",
							format: { type: "json_schema", schema: messagesSchema() },
						},
					},
				},
				{
					profile: "responses-api-v1",
					endpoint: "https://api.openai.com/v1/responses",
					settings: { kind: "responses" },
					headers: [
						["content-type", "application/json"],
						["authorization", "Bearer brokered"],
					],
					body: {
						model: draft.model,
						instructions: draft.system,
						input: [{ role: "user", content: draft.prompt }],
						text: {
							format: {
								type: "json_schema",
								name: "draft_output",
								strict: true,
								schema: responsesSchema(),
							},
						},
						stream: true,
						store: false,
					},
				},
				{
					profile: "chat-completions-v1",
					endpoint: "https://compatible.example/v1/chat/completions",
					settings: { kind: "compatible", format: "json_schema", allowPlaintextLan: false },
					headers: [["content-type", "application/json"]],
					body: {
						model: draft.model,
						messages: [
							{ role: "system", content: draft.system },
							{ role: "user", content: draft.prompt },
						],
						response_format: {
							type: "json_schema",
							json_schema: { name: "draft_output_v1", strict: true, schema: compatibleSchema() },
						},
						stream: false,
					},
				},
			] as const;
			expect(table.map(({ profile }) => profile)).toEqual(
				builtinRegistrations.map(({ profile }) => profile),
			);
			const held = seam.brokerVault();
			const policy = Object.freeze({ deniedAddresses: [], deniedPorts: [] });
			const brokers = [
				createProviderHttpBroker({
					registry: seam.composition.registry,
					vault: held.vault,
					networkPolicy: policy,
				}),
				createProviderHttpBroker({
					registry: createAiProfileRegistry(builtinRegistrations),
					vault: held.vault,
					networkPolicy: policy,
				}),
			];
			try {
				const rows: { profile: string; variant: string; seen: unknown[] }[] = [];
				const signal = new AbortController().signal;
				for (const row of table) {
					const headers: readonly (readonly [string, string])[] = row.headers;
					const variants: [string, readonly (readonly [string, string])[], object][] = [
						["accepted", headers, row.body],
						["model", headers, { ...row.body, model: "dytest-other-model" }],
						["member", headers, { ...row.body, dytest_member: true }],
						["type", headers.filter(([name]) => name !== "content-type"), row.body],
					];
					for (const [variant, sentHeaders, body] of variants) {
						const seen: unknown[] = [];
						for (const broker of brokers) {
							const net = network();
							const reads = vaultReads.count;
							const outcome = await net
								.run(() =>
									broker.execute(
										row.profile,
										{
											method: "POST",
											url: row.endpoint,
											headers: sentHeaders,
											body: new TextEncoder().encode(JSON.stringify(body)),
										},
										{ endpoint: row.endpoint, draft, settings: row.settings },
										held.reference,
										held.binding,
										signal,
									),
								)
								.then(
									() => "passed",
									(error: unknown) => (error instanceof ProviderHttpError ? "refused" : "thrown"),
								);
							seen.push({
								outcome,
								resolved: net.resolved.length,
								reads: vaultReads.count - reads,
								dialed: net.dialed.length,
							});
						}
						rows.push({ profile: row.profile, variant, seen });
					}
				}
				const accepted = { outcome: "refused", resolved: 1, reads: 1, dialed: 1 };
				const refusedRow = { outcome: "refused", resolved: 1, reads: 0, dialed: 0 };
				expect(rows).toEqual(
					rows.map(({ profile, variant }) => {
						const counts = variant === "accepted" ? accepted : refusedRow;
						return { profile, variant, seen: [counts, counts] };
					}),
				);
				expect(rows.map(({ variant }) => variant)).toEqual(
					table.flatMap(() => ["accepted", "model", "member", "type"]),
				);
			} finally {
				for (const broker of brokers) broker.close();
			}
		} finally {
			await seam.close();
		}
	});

	it("refuses a runtime list without newId or with any other change, before any effect", () => {
		listen();
		const events: string[] = [];
		const kinds = seamKindRegistry(events);
		const list = seamRuntime(kinds);
		const keys = Reflect.ownKeys(list).map(String);
		let reads = 0;
		const without = (key: string): object => {
			const copy: Record<string, unknown> = { ...list };
			Reflect.deleteProperty(copy, key);
			return copy;
		};
		const variants: [string, () => object][] = keys.map((key): [string, () => object] => [
			`no ${key}`,
			() => without(key),
		]);
		variants.push(["newId not a function", () => ({ ...list, newId: "dytest" })]);
		variants.push([
			"newId behind a getter",
			() =>
				Object.defineProperty({ ...list }, "newId", {
					enumerable: true,
					configurable: true,
					get: () => {
						reads++;
						return list.newId;
					},
				}),
		]);
		variants.push(["a fifteenth key", () => ({ ...list, dytestMember: () => undefined })]);
		variants.push([
			"newId under another key",
			() => ({ ...without("newId"), dytestNewId: list.newId }),
		]);
		const members = keys.filter((key) => key !== "builtinRegistrations" && key !== "newId");
		for (const key of members) variants.push([`${key} an object`, () => ({ ...list, [key]: {} })]);
		variants.push([
			"every member but newId an object",
			() => ({ ...list, ...Object.fromEntries(members.map((key) => [key, {}])) }),
		]);
		const registered = (entries: unknown): object => ({ ...list, builtinRegistrations: entries });
		const withFirst = (change: (entry: object) => object): object =>
			registered(
				Object.freeze(
					list.builtinRegistrations.map((entry, at) => (at === 0 ? change(entry) : entry)),
				),
			);
		variants.push(["unfrozen registrations", () => registered([...list.builtinRegistrations])]);
		variants.push([
			"proxied registrations",
			() => registered(new Proxy(list.builtinRegistrations, {})),
		]);
		variants.push(["an unfrozen registration", () => withFirst((entry) => ({ ...entry }))]);
		variants.push(["a proxied registration", () => withFirst((entry) => new Proxy(entry, {}))]);
		variants.push([
			"a registration with an extra member",
			() => withFirst((entry) => Object.freeze({ ...entry, dytest: true })),
		]);
		variants.push([
			"a registration whose profile isn't a string",
			() => withFirst((entry) => Object.freeze({ ...entry, profile: 7 })),
		]);
		variants.push([
			"a registration whose verify isn't a function",
			() => withFirst((entry) => Object.freeze({ ...entry, verify: "dytest" })),
		]);
		for (const key of ["profile", "verify"])
			variants.push([
				`a registration without its ${key}`,
				() =>
					withFirst((entry) =>
						Object.freeze(
							Object.fromEntries(Object.entries(entry).filter(([name]) => name !== key)),
						),
					),
			]);
		variants.push([
			"a registration whose endpoint isn't a string",
			() =>
				withFirst((entry) => Object.freeze({ ...entry, endpoint: new URL(SIWC_RESPONSES_URL) })),
		]);
		const last = list.builtinRegistrations.length - 1;
		const withLast = (change: (entry: object) => unknown): object =>
			registered(
				Object.freeze(
					list.builtinRegistrations.map((entry, at) => (at === last ? change(entry) : entry)),
				),
			);
		variants.push(["an unfrozen last registration", () => withLast((entry) => ({ ...entry }))]);
		variants.push(["a proxied last registration", () => withLast((entry) => new Proxy(entry, {}))]);
		variants.push([
			"a last registration with an extra member",
			() => withLast((entry) => Object.freeze({ ...entry, dytest: true })),
		]);
		variants.push([
			"a last registration whose profile isn't a string",
			() => withLast((entry) => Object.freeze({ ...entry, profile: 7 })),
		]);
		variants.push([
			"a last registration whose verify isn't a function",
			() => withLast((entry) => Object.freeze({ ...entry, verify: "dytest" })),
		]);
		variants.push([
			"a three-member registration whose verifyMetadata isn't a function",
			() => withFirst((entry) => Object.freeze({ ...entry, verifyMetadata: "dytest" })),
		]);
		variants.push([
			"registrations as a frozen plain object",
			() => registered(Object.freeze({ ...list.builtinRegistrations })),
		]);
		variants.push([
			"registrations as a frozen array-like",
			() =>
				registered(
					Object.freeze(
						Object.assign({ length: list.builtinRegistrations.length }, list.builtinRegistrations),
					),
				),
		]);
		variants.push([
			"registrations as a number",
			() => registered(list.builtinRegistrations.length),
		]);
		variants.push([
			"a sealed registrations array",
			() => registered(Object.seal([...list.builtinRegistrations])),
		]);
		variants.push(["a sealed registration", () => withFirst((entry) => Object.seal({ ...entry }))]);
		variants.push(["a null registration", () => withLast(() => null)]);
		const withAt = (index: number, change: (entry: object) => unknown): object =>
			registered(
				Object.freeze(
					list.builtinRegistrations.map((entry, at) => (at === index ? change(entry) : entry)),
				),
			);
		variants.push(["an unfrozen middle registration", () => withAt(1, (entry) => ({ ...entry }))]);
		variants.push([
			"a proxied middle registration",
			() => withAt(1, (entry) => new Proxy(entry, {})),
		]);
		variants.push([
			"a middle registration with an extra member",
			() => withAt(1, (entry) => Object.freeze({ ...entry, dytest: true })),
		]);
		variants.push([
			"a middle registration whose profile isn't a string",
			() => withAt(1, (entry) => Object.freeze({ ...entry, profile: 7 })),
		]);
		variants.push([
			"a middle registration whose verify isn't a function",
			() => withAt(1, (entry) => Object.freeze({ ...entry, verify: "dytest" })),
		]);
		variants.push([
			"a middle registration whose verifyMetadata isn't a function",
			() => withAt(1, (entry) => Object.freeze({ ...entry, verifyMetadata: "dytest" })),
		]);
		const accessor = (entry: object, key: string): object =>
			Object.freeze(
				Object.defineProperty({ ...entry }, key, {
					enumerable: true,
					configurable: true,
					get: () => {
						reads++;
						return Reflect.get(entry, key);
					},
				}),
			);
		for (const [index, place] of [
			[0, "first"],
			[1, "middle"],
		] as const) {
			for (const key of ["verify", "profile", "verifyMetadata", "endpoint"])
				variants.push([
					`a ${place} registration whose ${key} is an accessor`,
					() => withAt(index, (entry) => accessor(entry, key)),
				]);
			variants.push([
				`registrations whose ${place} element is an accessor`,
				() => {
					const copy = [...list.builtinRegistrations];
					const entry = copy[index];
					Object.defineProperty(copy, index, {
						enumerable: true,
						configurable: true,
						get: () => {
							reads++;
							return entry;
						},
					});
					return registered(Object.freeze(copy));
				},
			]);
		}
		variants.push([
			"frozen registrations with a missing middle element",
			() => {
				const copy = [...list.builtinRegistrations];
				Reflect.deleteProperty(copy, 1);
				return registered(Object.freeze(copy));
			},
		]);
		variants.push([
			"a registration with an extra symbol member",
			() => withFirst((entry) => Object.freeze({ ...entry, [Symbol("dytest")]: true })),
		]);
		variants.push([
			"a null-prototype list with a fifteenth key",
			() => Object.assign(Object.create(null) as object, list, { dytestMember: () => undefined }),
		]);
		variants.push([
			"a null-prototype list with newId behind a getter",
			() =>
				Object.defineProperty(Object.assign(Object.create(null) as object, list), "newId", {
					enumerable: true,
					configurable: true,
					get: () => {
						reads++;
						return list.newId;
					},
				}),
		]);
		variants.push([
			"a holder constructor that isn't one",
			() => ({ ...list, CredentialKindRegistry: () => ({}) }),
		]);
		variants.push([
			"a holder constructor that throws",
			() => ({
				...list,
				CredentialKindRegistry: class {
					constructor() {
						throw new Error("dytest holder");
					}
				},
			}),
		]);
		variants.push([
			"a list whose prototype has a null prototype",
			() => Object.assign(Object.create(Object.create(null)) as object, list),
		]);
		const revoked = (real: object): object => {
			const { proxy, revoke } = Proxy.revocable(real, {});
			revoke();
			return proxy;
		};
		variants.push(["revoked registrations", () => registered(revoked(list.builtinRegistrations))]);
		variants.push(["a revoked registration", () => withFirst(revoked)]);
		const refusals = new Set<unknown>();
		const outcomes = variants.map(([label, make]) => {
			try {
				compose.default(make() as HubCompositionRuntime);
				return [label, "returned"];
			} catch (error) {
				refusals.add(error);
				const fixed =
					error instanceof Error &&
					Object.getPrototypeOf(error) === Error.prototype &&
					error.message === REFUSED &&
					!("cause" in error);
				return [label, fixed ? "refused" : "thrown"];
			}
		});
		expect({
			keys: keys.length,
			outcomes,
			refusals: refusals.size,
			reads,
			made: kinds.made.length,
			events,
		}).toEqual({
			keys: 14,
			outcomes: variants.map(([label]) => [label, "refused"]),
			refusals: variants.length,
			reads: 0,
			made: 0,
			events: [],
		});
		const adapted = compose.default(list);
		expect({
			frozen: Object.isFrozen(adapted),
			keys: Reflect.ownKeys(adapted),
			entry: adapted.entry === siwcNamespace(),
			holder: adapted.credentialKinds === kinds.made[0],
			made: kinds.made.length,
			compose: typeof adapted.compose,
		}).toEqual({
			frozen: true,
			keys: ["entry", "plugins", "credentialKinds", "compose"],
			entry: true,
			holder: true,
			made: 1,
			compose: "function",
		});
		const bareKinds = seamKindRegistry([]);
		const bare = Object.assign(Object.create(null) as object, seamRuntime(bareKinds));
		let answered: unknown;
		try {
			answered = compose.default(bare as HubCompositionRuntime);
		} catch (error) {
			answered = error instanceof Error ? error.message : error;
		}
		expect({
			frozen: Object.isFrozen(answered),
			keys:
				typeof answered === "object" && answered !== null ? Reflect.ownKeys(answered) : answered,
			made: bareKinds.made.length,
		}).toEqual({
			frozen: true,
			keys: ["entry", "plugins", "credentialKinds", "compose"],
			made: 1,
		});
		return (async () => {
			const decoys: string[] = [];
			const decoy = <T extends object>(name: string, real: T): T => {
				const handler: ProxyHandler<T> = {};
				for (const trap of Reflect.ownKeys(Reflect))
					if (typeof trap === "string")
						Reflect.set(handler, trap, (...args: unknown[]): unknown => {
							decoys.push(`${name} ${trap}`);
							return Reflect.apply(
								Reflect.get(Reflect, trap) as (...of: unknown[]) => unknown,
								Reflect,
								args,
							);
						});
				return new Proxy(real, handler);
			};
			let given: Record<string, unknown> = {};
			const seam = await openComposeSeam({
				runtime: (made) => {
					given = { ...made };
					return given as unknown as HubCompositionRuntime;
				},
			});
			try {
				const originals = { ...given };
				// Records each later read of a member, and each use of what it gives.
				for (const name of keys) {
					const later = decoy(name, originals[name] as object);
					Object.defineProperty(given, name, {
						enumerable: true,
						configurable: true,
						get: () => {
							decoys.push(`${name} read`);
							return later;
						},
					});
				}
				const composition = await seam.compose().then(
					(made) => made,
					() => undefined,
				);
				expect({ composed: composition !== undefined, decoys: [...decoys] }).toEqual({
					composed: true,
					decoys: [],
				});
				const instance = seam.instances.signIn;
				const net = network();
				const connect = await net.run(() => runOp(seam.adminOps, SIWC_CONNECT_KIND, ulid()));
				const described = [
					credentialDeps().instances.describe(instance),
					signInDeps().instances.describe(instance),
				];
				const hint = await signInDeps().hints.signInHint(instance, new AbortController().signal);
				const shown = [JSON.stringify(composition), inspect(composition)];
				const { auth, refusal, refreshFailure } = credentialDeps();
				const passed = {
					...auth.network,
					...vi.mocked(createSiwcBroker).mock.calls.at(-1)?.[0],
				};
				const copied = Reflect.get(passed, "builtinRegistrations") as readonly unknown[];
				const listed = Reflect.get(originals, "builtinRegistrations") as readonly unknown[];
				const denied = refusal("REAUTH_REQUIRED", 401, "reauth");
				const failure = refreshFailure("temporary");
				await composition?.settled();
				expect({
					connect: connect?.done,
					described,
					hint,
					shown: shown.map((text) => typeof text),
					passed: keys.filter((key) => Reflect.get(passed, key) === originals[key]),
					copied: {
						frozen: Object.isFrozen(copied),
						anew: copied !== listed,
						entries:
							copied.length === listed.length && listed.every((entry, at) => copied[at] === entry),
					},
					classes: [
						Object.getPrototypeOf(denied) === CredentialRefusal.prototype,
						Object.getPrototypeOf(failure) === CredentialRefreshError.prototype,
					],
					resolved: [...net.resolved],
					dialed: net.dialed.length,
					decoys: [...decoys],
				}).toEqual({
					connect: { ok: false, code: "INSTANCE_UNKNOWN", notices: [SIWC_NOT_SIWC_LINE] },
					described: [seam.instances.lookup(instance), seam.instances.lookup(instance)],
					hint: null,
					shown: ["string", "string"],
					passed: [
						"captureEgressPolicy",
						"resolveEgressAnswers",
						"validateEgressAnswers",
						"createPinnedHttpsConnection",
						"createAiProfileRegistry",
						"refuse",
						"AiVerificationError",
						"ProviderHttpError",
						"responsesSchema",
					],
					copied: { frozen: true, anew: true, entries: true },
					classes: [true, true],
					resolved: [],
					dialed: 0,
					decoys: [],
				});
				await composition?.close();
				expect({ closed: [...decoys] }).toEqual({ closed: [] });
			} finally {
				await seam.close();
			}
		})();
	});

	it("rejects a context that isn't the eight members, before any effect", async () => {
		listen();
		const seam = await openComposeSeam();
		try {
			seam.events.length = 0;
			let reads = 0;
			const getter = (value: unknown): PropertyDescriptor => ({
				get: () => {
					reads++;
					return value;
				},
			});
			const vaultLike = (change: (methods: Record<string, unknown>) => void): object => {
				const methods: Record<string, unknown> = {};
				for (const method of VAULT_PORT) methods[method] = Reflect.get(seam.vault, method);
				change(methods);
				return methods;
			};
			const variants: [string, () => unknown][] = [];
			for (const name of CONTEXT_KEYS) {
				variants.push([`no ${name}`, () => seam.seamContext({ [name]: undefined })]);
				variants.push([
					`${name} behind a getter`,
					() => seam.seamContext({ [name]: getter(Reflect.get(seam.seamContext(), name)) }),
				]);
			}
			variants.push(["a callback port", () => seam.seamContext({ callbackPort: { value: 1455 } })]);
			variants.push(["an extra member", () => seam.seamContext({ dytest: { value: {} } })]);
			variants.push(["the context behind a proxy", () => new Proxy(seam.seamContext(), {})]);
			variants.push([
				"a context of a class",
				() => Object.assign(Object.create(Date.prototype), seam.seamContext()),
			]);
			for (const method of VAULT_PORT) {
				variants.push([
					`a vault without ${method}`,
					() =>
						seam.seamContext({
							vault: { value: vaultLike((methods) => Reflect.deleteProperty(methods, method)) },
						}),
				]);
				variants.push([
					`a vault whose ${method} isn't a function`,
					() =>
						seam.seamContext({
							vault: {
								value: vaultLike((methods) => {
									methods[method] = "dytest";
								}),
							},
						}),
				]);
			}
			for (const name of CONTEXT_KEYS)
				for (const [label, other] of [
					["null", null],
					["a string", "dytest"],
					["an empty object", {}],
				] as const)
					variants.push([
						`${name} is ${label}`,
						() => seam.seamContext({ [name]: { value: other } }),
					]);
			variants.push([
				"a lookup that is undefined",
				() => seam.seamContext({ lookup: { value: undefined } }),
			]);
			variants.push([
				"the lookup under another key",
				() =>
					seam.seamContext({
						lookup: undefined,
						dytestLookup: { value: Reflect.get(seam.seamContext(), "lookup") },
					}),
			]);
			variants.push([
				"a vault whose withCredential getter throws",
				() =>
					seam.seamContext({
						vault: {
							value: vaultLike((methods) => {
								Object.defineProperty(methods, "withCredential", {
									enumerable: true,
									configurable: true,
									get: (): never => {
										throw new Error("dytest vault");
									},
								});
							}),
						},
					}),
			]);
			variants.push(["an empty lifecycle", () => seam.seamContext({ lifecycle: { value: {} } })]);
			for (const name of ["registerBeforeRemove", "registerInstanceHosts"])
				variants.push([
					`a lifecycle whose ${name} isn't callable`,
					() => {
						const callable = {
							registerBeforeRemove: () => undefined,
							registerInstanceHosts: () => undefined,
						};
						return seam.seamContext({ lifecycle: { value: { ...callable, [name]: "dytest" } } });
					},
				]);
			const nullPrototype = (of: object): object =>
				Object.freeze(
					Object.defineProperties(
						Object.create(null) as object,
						Object.getOwnPropertyDescriptors(of),
					),
				);
			variants.push([
				"a null-prototype context with a callback port",
				() => nullPrototype(seam.seamContext({ callbackPort: { value: 1455 } })),
			]);
			for (const name of ["store", "audit", "clock"] as const)
				variants.push([
					`a null-prototype context with its ${name} behind a getter`,
					() => nullPrototype(seam.seamContext({ [name]: getter(seam[name]) })),
				]);
			variants.push([
				"a null-prototype context without lookup",
				() => nullPrototype(seam.seamContext({ lookup: undefined })),
			]);
			variants.push([
				"a null-prototype context with a symbol member",
				() => nullPrototype(Object.assign({ [Symbol("dytest")]: 1 }, seam.seamContext())),
			]);
			variants.push([
				"a context whose prototype has a null prototype",
				() => Object.assign(Object.create(Object.create(null)) as object, seam.seamContext()),
			]);
			const net = network();
			const outcomes: [string, string][] = [];
			for (const [label, make] of variants) {
				let result: unknown;
				try {
					result = net.run(() => seam.adapted.compose(make() as HubCompositionContext));
				} catch {
					outcomes.push([label, "threw"]);
					continue;
				}
				if (!(result instanceof Promise)) {
					outcomes.push([label, "not a promise"]);
					continue;
				}
				await composeRefused(result);
				outcomes.push([label, "rejected"]);
			}
			expect({
				outcomes,
				reads,
				...untouched(seam),
				resolved: [...net.resolved],
				dialed: net.dialed.length,
			}).toEqual({
				outcomes: variants.map(([label]) => [label, "rejected"]),
				reads: 0,
				...UNTOUCHED,
				resolved: [],
				dialed: 0,
			});
			await seam.compose();
			expect(seam.holder.calls).toEqual(["registerCredentialKind siwc"]);
		} finally {
			await seam.close();
		}
		const held = await openComposeSeam();
		try {
			const decoys: string[] = [];
			const decoy = <T extends object>(name: string, real: T): T => {
				const handler: ProxyHandler<T> = {};
				for (const trap of Reflect.ownKeys(Reflect))
					if (typeof trap === "string")
						Reflect.set(handler, trap, (...args: unknown[]): unknown => {
							decoys.push(`${name} ${trap}`);
							return Reflect.apply(
								Reflect.get(Reflect, trap) as (...of: unknown[]) => unknown,
								Reflect,
								args,
							);
						});
				return new Proxy(real, handler);
			};
			const context: Record<string, unknown> = { ...held.seamContext() };
			const lookup = context.lookup as (instance: string) => unknown;
			const composition = await held.compose(context as unknown as HubCompositionContext);
			for (const name of Reflect.ownKeys(context))
				Reflect.set(context, name, decoy(String(name), Reflect.get(context, name) as object));
			const known = held.instances.signIn;
			const unknown = ulid();
			const described = [
				credentialDeps().instances.describe(known),
				signInDeps().instances.describe(known),
				credentialDeps().instances.describe(unknown),
				signInDeps().instances.describe(unknown),
			];
			const replaced = [credentialDeps(), signInDeps()].map((deps) =>
				(["store", "audit", "clock"] as const).filter((name) => !Object.is(deps[name], held[name])),
			);
			const net = network();
			const connect = await net.run(() => runOp(held.adminOps, SIWC_CONNECT_KIND, unknown));
			const hint = await signInDeps().hints.signInHint(known, new AbortController().signal);
			const shown = [JSON.stringify(composition), inspect(composition)];
			await composition.settled();
			held.callVault(false);
			const port = credentialDeps().vault;
			const before = held.vaultCalls.length;
			for (const name of VAULT_PORT)
				Reflect.apply(port[name] as unknown as (...args: unknown[]) => unknown, undefined, [name]);
			const vault = held.vaultCalls
				.slice(before)
				.map(({ method, receiver, args }) => [method, receiver === held.vault, ...args]);
			held.callVault(true);
			expect({
				described,
				replaced,
				connect: connect?.done,
				hint,
				shown: shown.map((text) => typeof text),
				vault,
				resolved: [...net.resolved],
				dialed: net.dialed.length,
				decoys,
			}).toEqual({
				described: [lookup(known), lookup(known), undefined, undefined],
				replaced: [[], []],
				connect: { ok: false, code: "INSTANCE_UNKNOWN", notices: [SIWC_NOT_SIWC_LINE] },
				hint: null,
				shown: ["string", "string"],
				vault: VAULT_PORT.map((name) => [name, true, name]),
				resolved: [],
				dialed: 0,
				decoys: [],
			});
			await composition.close();
			expect({ closed: [...decoys] }).toEqual({ closed: [] });
		} finally {
			await held.close();
		}
		const bare = await openComposeSeam();
		try {
			const outcome = await bare
				.compose(
					Object.assign(Object.create(null) as object, bare.seamContext()) as HubCompositionContext,
				)
				.then(
					() => "composed",
					(error: unknown) => (error instanceof Error ? error.message : "thrown"),
				);
			expect({ outcome, holder: [...bare.holder.calls] }).toEqual({
				outcome: "composed",
				holder: ["registerCredentialKind siwc"],
			});
		} finally {
			await bare.close();
		}
		clearRecorders();
		const capture = await openComposeSeam({
			runtime: (list) => ({
				...list,
				captureEgressPolicy: (): never => {
					throw new Error("dytest capture");
				},
			}),
		});
		try {
			await composeRefused(capture.compose());
			expect(untouched(capture)).toEqual(UNTOUCHED);
		} finally {
			await capture.close();
		}
	});

	it("hands the credentials a frozen port of the vault's ten methods, each taken at compose", async () => {
		listen();
		const members = [
			"createInTransaction",
			"replaceInTransaction",
			"invalidateInTransaction",
			"purgeInTransaction",
			"purgeOwnerInTransaction",
			"describeInTransaction",
			"withCredential",
			"withRevocableCredential",
			"assertRefreshCurrentInTransaction",
			"hasCredentialInTransaction",
		] as const satisfies readonly (keyof SiwcVaultPort)[];
		const listed: [Exclude<keyof SiwcVaultPort, (typeof members)[number]>] extends [never]
			? true
			: false = true;
		const seam = await openComposedHub();
		const kept = new Map(
			members.map((name) => [name, Object.getOwnPropertyDescriptor(seam.vault, name)] as const),
		);
		try {
			const port = credentialDeps().vault;
			expect({
				listed,
				same: (port as unknown) === seam.vault,
				frozen: Object.isFrozen(port),
				plain: Object.getPrototypeOf(port) === Object.prototype,
				keys: Reflect.ownKeys(port).map(String).sort(),
				functions: members.map((name) => typeof port[name]),
			}).toEqual({
				listed: true,
				same: false,
				frozen: true,
				plain: true,
				keys: [...members].sort(),
				functions: members.map(() => "function"),
			});
			let replaced = 0;
			for (const name of members)
				Object.defineProperty(seam.vault, name, {
					configurable: true,
					writable: true,
					value: () => {
						replaced++;
						throw new Error("dytest: replaced");
					},
				});
			seam.callVault(false);
			const before = seam.vaultCalls.length;
			const markers = members.map((name) => Object.freeze({ marker: name }));
			for (const [index, name] of members.entries())
				Reflect.apply(port[name] as unknown as (...args: unknown[]) => unknown, undefined, [
					markers[index],
				]);
			const calls = seam.vaultCalls
				.slice(before)
				.map(({ method, receiver, args }) => ({ method, receiver: receiver === seam.vault, args }));
			seam.callVault(true);
			const instance = seam.instances.signIn;
			const signed = await seam.grant(signInDeps().sink, { instance });
			const front = await seam.authFront();
			const ran = await front.net(() => runOp(seam.adminOps, DISCONNECT, instance));
			expect({
				calls,
				replaced,
				status: seam.vault.peek(signed.reference)?.status,
				done: ran?.done,
			}).toEqual({
				calls: members.map((name, index) => ({
					method: name,
					receiver: true,
					args: [markers[index]],
				})),
				replaced: 0,
				status: "disconnected",
				done: { ok: true, ownerAction: false, notices: [SIWC_DISCONNECT_LINES.confirmed] },
			});
		} finally {
			seam.callVault(true);
			for (const [name, descriptor] of kept)
				if (descriptor !== undefined) Object.defineProperty(seam.vault, name, descriptor);
			await seam.close();
		}
		const scripted = await openComposeSeam();
		try {
			const calls: unknown[] = [];
			let answer = (): unknown => undefined;
			const vault: Record<string, unknown> = {};
			for (const name of members)
				vault[name] = function (this: unknown, ...args: unknown[]): unknown {
					calls.push([name, this === vault, ...args]);
					return answer();
				};
			await scripted.compose(scripted.seamContext({ vault: { value: vault } }));
			const port = credentialDeps().vault;
			const given = [{ tx: 1 }, REFERENCE, { owner: 1 }, "disconnect", { actor: 1 }, 6];
			const answers: unknown[] = [];
			for (const name of members) {
				const call = (gives: () => unknown): unknown => {
					answer = gives;
					return Reflect.apply(
						port[name] as unknown as (...args: unknown[]) => unknown,
						undefined,
						given,
					);
				};
				const rejecting = Promise.reject(new Error("dytest vault later"));
				rejecting.catch(() => undefined);
				const same = [{}, {}, rejecting].map((of) => call(() => of) === of);
				const failure = new Error("dytest vault");
				let thrown: unknown;
				try {
					call(() => {
						throw failure;
					});
				} catch (error) {
					thrown = error;
				}
				answers.push({ name, same, thrown: thrown === failure });
			}
			expect({ answers, calls }).toEqual({
				answers: members.map((name) => ({ name, same: [true, true, true], thrown: true })),
				calls: members.flatMap((name) => Array.from({ length: 4 }, () => [name, true, ...given])),
			});
		} finally {
			await scripted.close();
		}
	});

	it("checks the recorded registrations before it replays any", async () => {
		listen();
		const original = vi.mocked(composeSiwcCredentials).getMockImplementation();
		if (original === undefined) throw new Error("dytest: no credentials recorder");
		type Hooks = Parameters<typeof composeSiwcCredentials>[0];
		const registration = Object.freeze({
			ownerKind: "provider",
			profiles: Object.freeze(["responses-plan-v1"]),
			parse: () => undefined,
			refreshDueAt: () => null,
			token: async () => undefined,
		}) as unknown as SiwcKindRegistration;
		const handler: AdminOpHandler = async () =>
			Object.freeze({
				notices: Object.freeze([]),
				done: Promise.resolve(Object.freeze({ ok: true, ownerAction: false, notices: [] })),
			});
		const kind = (hooks: Hooks): void => hooks.registerCredentialKind("siwc", registration);
		const op = (hooks: Hooks): void => hooks.registerAdminOp(DISCONNECT, handler);
		const sequences: [string, ((hooks: Hooks) => void)[]][] = [
			["no call", []],
			["the kind alone", [kind]],
			["the disconnect, then the kind", [op, kind]],
			["the kind twice", [kind, kind]],
			["the kind, the disconnect and a third call", [kind, op, op]],
		];
		const outcomes: unknown[] = [];
		try {
			for (const [label, calls] of sequences) {
				const ended: string[] = [];
				vi.mocked(composeSiwcCredentials).mockImplementation((hooks) => {
					for (const call of calls) call(hooks);
					return Object.freeze({
						close: async () => {
							ended.push("close");
						},
						settled: async () => {
							ended.push("settled");
						},
					}) as unknown as SiwcCredentials;
				});
				clearRecorders();
				const seam = await openComposeSeam();
				try {
					const facade = Object.freeze({
						wallMs: () => seam.clock.wallMs(),
						monotonicMs: () => seam.clock.monotonicMs(),
						after: (ms: number, signal?: AbortSignal) => seam.clock.after(ms, signal),
					});
					const waits = seam.clock.waits.length;
					const pending = seam.clock.pending();
					await composeRefused(seam.compose(seam.seamContext({ clock: { value: facade } })));
					await new Promise((resolve) => setImmediate(resolve));
					await new Promise((resolve) => setTimeout(resolve, 0));
					outcomes.push({
						clock: [seam.clock.waits.length - waits, seam.clock.pending() - pending],
						label,
						holder: [...seam.holder.calls],
						ops: [...seam.adminOps.calls],
						lifecycle: [...seam.lifecycle.calls],
						connect: seam.adminOps.adminOps.has(SIWC_CONNECT_KIND),
						credentials: vi.mocked(composeSiwcCredentials).mock.calls.length,
						ended,
					});
				} finally {
					await seam.close();
				}
			}
		} finally {
			vi.mocked(composeSiwcCredentials).mockImplementation(original);
		}
		expect(outcomes).toEqual(
			sequences.map(([label]) => ({
				clock: [0, 0],
				label,
				holder: [],
				ops: [],
				lifecycle: [],
				connect: false,
				credentials: 1,
				ended: ["close", "settled"],
			})),
		);
		const failing: [string, "close" | "settled"][] = [
			["a credentials close that rejects", "close"],
			["a credentials settle that rejects", "settled"],
		];
		const failures: unknown[] = [];
		try {
			for (const [label, which] of failing) {
				const needle = canary(which);
				const ended: string[] = [];
				vi.mocked(composeSiwcCredentials).mockImplementation(
					() =>
						Object.freeze({
							close: async () => {
								ended.push("close");
								if (which === "close") throw new Error(`dytest ${needle}`);
							},
							settled: async () => {
								ended.push("settled");
								if (which === "settled") {
									await new Promise((resolve) => setImmediate(resolve));
									ended.push("settle ended");
									throw new Error(`dytest ${needle}`);
								}
							},
						}) as unknown as SiwcCredentials,
				);
				clearRecorders();
				const seam = await openComposeSeam();
				try {
					const facade = Object.freeze({
						wallMs: () => seam.clock.wallMs(),
						monotonicMs: () => seam.clock.monotonicMs(),
						after: (ms: number, signal?: AbortSignal) => seam.clock.after(ms, signal),
					});
					const waits = seam.clock.waits.length;
					const pending = seam.clock.pending();
					const error = await composeRefused(
						seam.compose(seam.seamContext({ clock: { value: facade } })),
					);
					const refusal = {
						label,
						stackType: typeof Reflect.get(error, "stack"),
						ended: [...ended],
						keys: Reflect.ownKeys(error).map(String).sort(),
						message: Object.getOwnPropertyDescriptor(error, "message"),
						stack: Object.getOwnPropertyDescriptor(error, "stack"),
						leaked: leaked(seam.surfaces(error), [needle]),
					};
					await new Promise((resolve) => setImmediate(resolve));
					await new Promise((resolve) => setTimeout(resolve, 0));
					failures.push({
						...refusal,
						clock: [seam.clock.waits.length - waits, seam.clock.pending() - pending],
						holder: [...seam.holder.calls],
						ops: [...seam.adminOps.calls],
						lifecycle: [...seam.lifecycle.calls],
						connect: seam.adminOps.adminOps.has(SIWC_CONNECT_KIND),
					});
				} finally {
					await seam.close();
				}
			}
		} finally {
			vi.mocked(composeSiwcCredentials).mockImplementation(original);
		}
		const message = { value: REFUSED, writable: true, enumerable: false, configurable: true };
		const stack = Object.getOwnPropertyDescriptor(new Error(), "stack");
		expect(failures).toEqual([
			{
				label: "a credentials close that rejects",
				stackType: "string",
				clock: [0, 0],
				ended: ["close"],
				keys: ["message", "stack"],
				message,
				stack,
				holder: [],
				ops: [],
				lifecycle: [],
				connect: false,
				leaked: [],
			},
			{
				label: "a credentials settle that rejects",
				stackType: "string",
				clock: [0, 0],
				ended: ["close", "settled", "settle ended"],
				keys: ["message", "stack"],
				message,
				stack,
				holder: [],
				ops: [],
				lifecycle: [],
				connect: false,
				leaked: [],
			},
		]);
	});

	it("exports the adapter as a frozen function with only its length and name", () => {
		listen();
		const adapter: unknown = compose.default;
		const declared = { length: 1, name: "" };
		const held = (key: string): unknown =>
			typeof adapter === "function"
				? Object.getOwnPropertyDescriptor(adapter, key)?.value
				: undefined;
		expect({
			type: typeof adapter,
			frozen: Object.isFrozen(adapter),
			keys: typeof adapter === "function" ? Reflect.ownKeys(adapter).map(String).sort() : [],
			length: held("length"),
			name: held("name"),
			prototype:
				typeof adapter === "function" && Object.getPrototypeOf(adapter) === Function.prototype,
		}).toEqual({
			type: "function",
			frozen: true,
			keys: ["length", "name"],
			length: declared.length,
			name: declared.name,
			prototype: true,
		});
	});
});
