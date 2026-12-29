import type { EventFrame as Frame } from "@draftyak/protocol/device-api";
import { vi } from "vitest";
import WebSocket from "ws";
import type { OpenNativeDraftingSources } from "../../src/api/device/drafting-context.ts";
import type { NativeOutboxFooterPolicy } from "../../src/api/device/outbox-context.ts";
import type { HubSession, HubSessionOptions } from "../../src/lifecycle/session.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { SessionFixture } from "../lifecycle/session-helpers.ts";
import type { FakeDevice, FakeDeviceIdentity } from "../support/fake-device/client.ts";

requireLoopbackNetworkGuard();
const [
	{ EventFrame },
	{ canonicalize },
	{ openNativeDeviceApi },
	HubSessions,
	{ nativeBinding },
	{ openFakeDevice },
] = await Promise.all([
	import("@draftyak/protocol/device-api"),
	import("@draftyak/protocol/jcs"),
	import("../../src/index.ts"),
	import("../../src/lifecycle/session.ts"),
	import("../lifecycle/session-helpers.ts"),
	import("../support/fake-device/client.ts"),
]);

const opened: Array<() => Promise<void> | void> = [];
/** Closes everything this module opened, newest first. */
export async function closeRunning(): Promise<void> {
	for (const close of opened.splice(0).reverse()) await close();
}

export interface RunningHub {
	readonly port: number;
	readonly session: HubSession;
}
export interface RunningHubOptions extends Partial<HubSessionOptions> {
	/** Without one the hub refuses every request to send. */
	readonly footerPolicy?: NativeOutboxFooterPolicy;
	/** Without it every request for a draft is refused. */
	readonly drafting?: OpenNativeDraftingSources;
}
/**
 * The product listener over a prepared folder, with the session it opened for itself. With a version
 * it opens its control channel too.
 */
export async function openRunningHub(
	fixture: Pick<SessionFixture, "folder" | "key">,
	{ footerPolicy, drafting, ...parts }: RunningHubOptions = {},
	version?: string,
): Promise<RunningHub & { close(): Promise<void> }> {
	const actual = HubSessions.openHubSession;
	let session: HubSession | undefined;
	const opening = vi.spyOn(HubSessions, "openHubSession").mockImplementation(async (options) => {
		session = await actual(options);
		return session;
	});
	try {
		const context = await openNativeDeviceApi(
			{ folder: fixture.folder, nativeBinding, masterKey: fixture.key(), ...parts },
			Object.freeze({
				testUpstreams: false,
				runtimeMode: "service" as const,
				...(footerPolicy && { footerPolicy }),
				...(version === undefined ? {} : { version }),
			}),
			undefined,
			undefined,
			drafting,
		);
		if (!session) throw new Error("The context opened no session");
		return { port: context.endpoint.port, session, close: () => context.close() };
	} finally {
		opening.mockRestore();
	}
}
/** The same hub, closed by `closeRunning`. */
export async function runHub(
	fixture: Pick<SessionFixture, "folder" | "key">,
	options?: RunningHubOptions,
): Promise<RunningHub> {
	const { close, ...hub } = await openRunningHub(fixture, options);
	opened.push(close);
	return hub;
}

/** One TLS connection that has not sent anything yet. */
export async function dial(
	port: number,
	hid: string,
	identity: FakeDeviceIdentity,
): Promise<FakeDevice> {
	const client = await openFakeDevice({ port, hid }, identity);
	opened.push(() => client.close());
	return client;
}

export interface EventStream {
	readonly frames: readonly Frame[];
	/** The close code. */
	readonly closed: Promise<number>;
	readonly socket: WebSocket;
	close(): Promise<void>;
}
/** An event stream resumed from `after`, once its first frame has arrived. */
export async function openStream(
	port: number,
	identity: FakeDeviceIdentity,
	after: string | null = null,
): Promise<EventStream> {
	const socket = new WebSocket(`wss://127.0.0.1:${port}/device/v1/events`, "draftyak.events.v1", {
		key: identity.transportKey.export({ format: "pem", type: "pkcs8" }),
		cert: identity.certificate,
		rejectUnauthorized: false,
		perMessageDeflate: false,
	});
	const frames: Frame[] = [];
	const closed = new Promise<number>((resolve) => socket.once("close", resolve));
	const close = async (): Promise<void> => {
		socket.close();
		await closed;
	};
	opened.push(async () => {
		socket.terminate();
		await closed;
	});
	socket.on("error", () => {});
	socket.on("message", (data) => frames.push(EventFrame.parse(JSON.parse(String(data)))));
	socket.once("open", () => socket.send(canonicalize({ after })));
	await new Promise<void>((resolve, reject) => {
		socket.once("message", () => resolve());
		socket.once("close", () => reject(new Error("The event stream was refused")));
	});
	return { frames, closed, socket, close };
}
