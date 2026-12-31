import type { Challenge, OperationReview } from "@draftyak/protocol/device-api";
import type { DeviceCapability } from "@draftyak/protocol/entities/device";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { DeviceHub, PairedDevice } from "../m4-confirmation/fixture.ts";
import type { Answer } from "../m4-device-authority/asking.ts";
import type { RunningHub } from "../m4-device-routes/running.ts";

requireLoopbackNetworkGuard();
const [{ ask }, { PIN }, { dial }] = await Promise.all([
	import("../m4-device-authority/asking.ts"),
	import("../m4-confirmation/fixture.ts"),
	import("../m4-device-routes/running.ts"),
]);

export type Rights = readonly DeviceCapability[];
export const DESKTOP: Rights = ["read", "draft", "organize", "approve", "admin"];
export const APPROVER: Rights = ["read", "draft", "organize", "approve"];
export const MOBILE: Rights = ["read", "draft", "organize"];

const named = (capabilities: unknown) => (capabilities === undefined ? {} : { capabilities });

/** An admin leaves a device only these rights. */
export const narrow = (
	{ port }: RunningHub,
	by: PairedDevice,
	device: string,
	capabilities: unknown,
): Promise<Answer> =>
	ask(port, by.client, "PUT", `/api/v1/devices/${device}/capabilities`, named(capabilities));

/** An admin asks to give a device rights: the whole set it should hold. */
export const request = (
	{ port }: RunningHub,
	by: PairedDevice,
	device: string,
	capabilities: unknown,
): Promise<Answer> =>
	ask(port, by.client, "POST", "/device/v1/operations", {
		kind: "security.device-capabilities",
		ids: [device],
		...named(capabilities),
	});

export interface Signed {
	readonly id: string;
	readonly review: OperationReview;
	send(): Promise<Answer>;
}
/** The same request, reviewed, challenged and signed: only the hub's decision is missing. */
export async function sign(
	hub: RunningHub,
	by: PairedDevice,
	device: string,
	capabilities: Rights,
	pin: string = PIN,
): Promise<Signed> {
	const { port, session } = hub;
	const { client } = by;
	const { id } = (await request(hub, by, device, capabilities)).body as { id: string };
	const wanted = { kind: "admin.v1", id } as const;
	const shown = await ask(port, client, "GET", `/device/v1/operations/${id}`);
	const review = shown.body as OperationReview;
	const given = await ask(port, client, "POST", "/device/v1/challenges", wanted);
	const signer = await dial(port, session.hid, client);
	const envelope = signer.envelope({
		challenge: given.body as Challenge,
		request: wanted,
		review,
		device: by.id,
		pin,
	});
	return { id, review, send: () => ask(port, client, "POST", "/device/v1/admin", envelope) };
}

export interface RecordedChange {
	readonly action: string;
	readonly actor: string;
	readonly refs: unknown;
}
/** Every change of rights in the audit log. */
export const recorded = ({ session }: DeviceHub): RecordedChange[] =>
	session.store
		.read((db) =>
			db.all<{ action: string; actor: string; refs: string }>(
				"SELECT action,actor_id AS actor,refs FROM main.audit_events WHERE action GLOB 'device.capabilities_*' ORDER BY seq",
			),
		)
		.map(({ refs, ...change }) => ({ ...change, refs: JSON.parse(refs) as unknown }));

/** Rights as a stored row only: the hub never takes one from a device that can approve. */
export function writeRights(
	{ session }: Pick<DeviceHub, "session">,
	device: PairedDevice,
	rights: number,
): void {
	session.store.write((tx) => {
		tx.run("UPDATE main.devices SET capabilities=? WHERE id=?", [rights, device.id]);
	});
}
