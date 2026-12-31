import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nativePluginInputs } from "../../src/lifecycle/native-session-context.ts";
import { nativeNetworkPolicy } from "../../src/lifecycle/session.ts";
import { captureEgressPolicy, type EgressPolicy } from "../../src/plugins/broker/network/index.ts";
import { BUNDLED_PLUGIN_IDS } from "../../src/plugins/installer/policy.ts";
import { prepareRouteDevices } from "../api/device/route-helpers.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import { bundle } from "../plugins/installer-fixtures.ts";
import { refusalNow, type SessionFixture, sessionFixture } from "./session-helpers.ts";

requireLoopbackNetworkGuard();

const SOURCE = path.resolve(import.meta.dirname, "../../src");
const files = new Map(
	readdirSync(SOURCE, { recursive: true, encoding: "utf8" })
		.filter((name) => name.endsWith(".ts"))
		.map((name) => [
			name.replaceAll("\\", "/"),
			readFileSync(path.join(SOURCE, name), "utf8").replaceAll("\r\n", "\n"),
		]),
);

/** Modules that open a connection, look a name up, start a program or load code. */
const REACH =
	/^import (?!type )([^;]*?) from "((?:node:)?(?:child_process|cluster|dgram|dns|dns\/promises|http|http2|https|inspector|module|net|tls|vm|worker_threads)|ws|undici)";$/gm;

/** What a file imports from them, without types. */
function reach(text: string): string[] {
	return [...text.matchAll(REACH)].flatMap(([, names = "", from = ""]) =>
		names
			.split(/[{},]/)
			.map((name) => name.trim())
			.filter((name) => name !== "" && !name.startsWith("type "))
			.map((name) => `${from} ${name.split(" as ")[0]}`),
	);
}

/** They take every connection from the pinned ones, which ask the hub's policy. */
const OUTSIDE = {
	"channels/gmail/connection/google-credentials.ts": ["node:https request"],
	"channels/gmail/connection/google-requests.ts": ["node:https request"],
	"channels/gmail/readback-http.ts": ["node:https request"],
	"identity/native-slack-connect-probe.ts": ["node:https request"],
	"outbox/http-send.ts": ["node:https request"],
	"plugins/broker/channel/native-connection.ts": ["node:https Agent", "node:tls TLSSocket"],
	"plugins/broker/host-fetch.ts": ["node:https request"],
	"plugins/broker/provider-http.ts": ["node:http request", "node:https request"],
};
/** The pinned connections themselves, and the only place that asks a name server. */
const NETWORK = {
	"plugins/broker/network/address-facts.ts": ["node:net BlockList", "node:net isIP"],
	"plugins/broker/network/addresses.ts": ["node:dns/promises Resolver", "node:net isIP"],
	"plugins/broker/network/pinned-http.ts": ["node:http Agent", "node:net isIP", "node:net Socket"],
	"plugins/broker/network/pinned-https.ts": ["node:https Agent", "node:net isIP"],
};
/** They stay on this computer, start the plugins without a network, or only name a type. */
const INSIDE = {
	"ai/compatible-process.ts": ["node:child_process ChildProcess"],
	"api/device/events-websocket.ts": ["node:tls TLSSocket", "ws WebSocket", "ws WebSocketServer"],
	"api/device/routes.ts": ["node:http createServer", "node:tls TLSSocket"],
	"authz/native-peer.ts": ["node:tls createServer", "node:tls TLSSocket"],
	"channels/gmail/connection/host-callback.ts": ["node:http createServer"],
	"identity/device-pairing/addresses.ts": ["node:net isIP"],
	"identity/device-pairing/this-computer.ts": ["node:net connect", "node:net createServer"],
	"kernel/control.ts": ["node:net connect", "node:net createServer"],
	"plugins/supervisor/memory.ts": ["node:child_process childProcess"],
	"plugins/supervisor/process.ts": ["node:child_process childProcess"],
};

describe("the hub's source", () => {
	it("can reach outside only from the files that are listed here", () => {
		const found = [...files].flatMap(([name, text]) => {
			const names = reach(text);
			return names.length === 0 ? [] : [[name, names.toSorted()] as const];
		});
		const known = Object.entries({ ...OUTSIDE, ...NETWORK, ...INSIDE });
		expect(Object.fromEntries(found)).toEqual(
			Object.fromEntries(known.map(([name, names]) => [name, names.toSorted()])),
		);
	});

	it.each(Object.keys(OUTSIDE))("connects only as the hub's policy allows in %s", (name) => {
		expect(files.get(name)).toMatch(/\bcreate(?:PinnedHttps?|NativeMetadata)Connection\(/);
	});

	it("has one policy of its own, for a hub that is started without one", () => {
		const fixed = [...files].filter(([, text]) => /\bdenied(?:Addresses|Ports)\b/.test(text));
		expect(fixed.map(([name]) => name)).toEqual(["plugins/broker/network/addresses.ts"]);
		expect(files.get("plugins/broker/network/addresses.ts")?.match(/deniedAddresses: \[/g)).toEqual(
			["deniedAddresses: ["],
		);
	});

	it("never names the policy where a build starts its hub", () => {
		expect(files.get("hub.ts")).toContain("runDesktopHub(");
		expect(files.get("hub.ts")).not.toContain("networkPolicy");
	});

	it("uses no other way to the outside", () => {
		const others =
			/\bnew (?:WebSocket|EventSource|XMLHttpRequest)\(|\bglobalThis\.fetch\b|\bprocess\.(?:binding|getBuiltinModule)\b|\brequire\(/;
		expect([...files].filter(([, text]) => others.test(text)).map(([name]) => name)).toEqual([]);
		const calls = [...files].filter(([, text]) =>
			/(?<![\w.])(?:await |return |= )fetch\(/.test(text),
		);
		expect(calls.map(([name]) => name)).toEqual(["ai/compatible-child.ts"]);
	});
});

describe("the policy of a session", () => {
	const limited: EgressPolicy = { deniedAddresses: ["192.0.2.1"], deniedPorts: [9443] };
	let f: SessionFixture;
	beforeEach(() => {
		f = sessionFixture();
	});
	afterEach(() => f.remove());

	it("is the one it was opened with, until it closes", async () => {
		const networkPolicy = captureEgressPolicy(limited);
		const session = await f.open({ networkPolicy });
		expect(nativeNetworkPolicy(session)).toBe(networkPolicy);
		await session.close();
		expect(refusalNow(() => nativeNetworkPolicy(session)).code).toBe("SESSION_UNAVAILABLE");
	});

	it("is what the plugins' network and channels get", async () => {
		await prepareRouteDevices(f);
		const networkPolicy = captureEgressPolicy(limited);
		const bundles = BUNDLED_PLUGIN_IDS.map((id) => ({ id, package: bundle(id).lock }));
		const session = await f.open({ networkPolicy, bundles });
		expect(nativePluginInputs(session).networkPolicy).toBe(networkPolicy);
	});

	it("is a copy that later changes don't reach", async () => {
		const deniedPorts = [9443];
		const session = await f.open({ networkPolicy: { deniedAddresses: [], deniedPorts } });
		deniedPorts.pop();
		expect(nativeNetworkPolicy(session).deniedPorts).toContain(9443);
	});

	it("refuses only local addresses and ports when nobody gave one", async () => {
		const session = await f.open();
		expect(nativeNetworkPolicy(session)).toMatchObject({ deniedAddresses: [], allowLocal: false });
		expect(nativeNetworkPolicy(session)).not.toHaveProperty("testRoutes");
	});
});
