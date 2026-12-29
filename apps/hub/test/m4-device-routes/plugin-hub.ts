import { type Challenge, DEVICE_API_ROUTES } from "@draftyak/protocol/device-api";
import { canonicalize } from "@draftyak/protocol/jcs";
import { expect } from "vitest";
import type { ActivePluginInstance } from "../../src/plugins/activation/index.ts";
import type { PluginRelease } from "../../src/plugins/activation/release.ts";
import type { BundledPluginPin } from "../../src/plugins/installer/index.ts";
import type { TestDevice } from "../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { TestPlugin } from "../plugins/activation/helpers.ts";
import type { runHub } from "./running.ts";
import { http, reply } from "./standings.ts";

requireLoopbackNetworkGuard();
const { envelope: signed } = await import("../m4-pending-admin/fixture.ts");
const { madeReady, signedRelease } = await import("../plugins/activation/helpers.ts");
const { nativePluginActivations } = await import("../../src/lifecycle/session.ts");
const { activePluginInstance } = await import("../../src/plugins/activation/index.ts");

export type Hub = Awaited<ReturnType<typeof runHub>>;

export interface Answer {
	readonly status: string;
	readonly body: ReturnType<typeof JSON.parse>;
}

export const bundlesOf = (...items: readonly TestPlugin[]): BundledPluginPin[] =>
	items.map(({ id, bundle }) => ({ id, package: { ...bundle.lock } }));
/** A release that signs what each of these answers with. Only the packaged app has a real one. */
export const signs =
	(...items: readonly TestPlugin[]): ((session: unknown) => Promise<PluginRelease>) =>
	async (session) => {
		const releases = await Promise.all(
			items.map(async (item) => ({ item, release: await signedRelease(session, item) })),
		);
		const of = (id: string, version: string) =>
			releases.find(({ item }) => item.id === id && item.version === version)?.release ??
			expect.unreachable();
		return {
			appVersion: "3.2.1",
			versions: items.map(({ id, version }) => ({ id, version })),
			archive: (id, version) => of(id, version).archive(id, version),
			check: (id, version) => of(id, version).check(id, version),
			assertCurrent: () => {},
		};
	};

/** One request on a connection of its own. */
export async function ask(
	{ port }: Hub,
	device: TestDevice,
	...[route, body, id = ""]: [route: string, body?: unknown, id?: string]
): Promise<Answer> {
	const found = DEVICE_API_ROUTES.find((row) => row.id === route) ?? expect.unreachable();
	const text = body === undefined ? "" : canonicalize(body);
	const bytes = http(port, found.method, found.path.replace("<id>", id), [], text);
	const answer = await reply(port, device, bytes);
	return { status: answer.status, body: JSON.parse(answer.body ?? "null") };
}
/** The answer to the owner's approval of an open request. */
export async function approve(
	hub: Hub,
	device: TestDevice,
	{ id }: { readonly id: string },
): Promise<string> {
	const challenge = await ask(hub, device, "challenge", { kind: "admin.v1", id });
	const envelope = signed(challenge.body as Challenge, device);
	return (await ask(hub, device, "admin", envelope)).status;
}

type Change = "plugin.install" | "plugin.upgrade";
export async function request(
	hub: Hub,
	device: TestDevice,
	{ id, version }: TestPlugin,
	kind: Change = "plugin.install",
): Promise<Answer> {
	const activations = await nativePluginActivations(hub.session);
	// The hub unpacks the app's plugins by itself, and nothing unpacks one of them twice at once.
	await madeReady(activations);
	const { registryId, versionId } = await activations.stage(id, version);
	return ask(hub, device, "new-operation", { kind, ids: [registryId, versionId] });
}
export async function switchOn(
	hub: Hub,
	device: TestDevice,
	item: TestPlugin,
	kind?: Change,
): Promise<void> {
	const { status, body } = await request(hub, device, item, kind);
	expect(status).toBe("200");
	expect(await approve(hub, device, body)).toBe("200");
}
export async function switchOff(
	{ session }: Hub,
	{ id }: TestPlugin,
	generation: number,
): Promise<void> {
	const activations = await nativePluginActivations(session);
	activations.write((scope) => activations.disable(scope, id, generation));
}
export const active = ({ session }: Hub, { id }: TestPlugin): ActivePluginInstance | undefined =>
	session.store.read((db) => activePluginInstance(db, id));
export const instanceOf = (hub: Hub, item: TestPlugin): string =>
	active(hub, item)?.pluginInstanceId ?? expect.unreachable();
