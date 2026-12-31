import { generateKeyPairSync, randomBytes } from "node:crypto";
import { exportSpki } from "@draftyak/protocol/sign";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { DeviceHub } from "./fixture.ts";

requireLoopbackNetworkGuard();
const [{ insertCandidate }, { newId }] = await Promise.all([
	import("../../src/identity/devices-rows.ts"),
	import("../../src/kernel/ids.ts"),
]);

let later = 0;
/** A claimed device without the TLS connection of a real pairing; each one is newer than the last. */
export function seedDevice(hub: DeviceHub, name: string, owned = true): string {
	const { devices, store } = hub.session;
	const { epoch, ownerUserId } = devices.currentState();
	later += 1;
	const id = newId(Date.now() + 60_000 + later);
	const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
	store.write((tx) =>
		insertCandidate(store, tx, {
			id,
			userId: owned ? ownerUserId : null,
			name,
			spkiSha256: randomBytes(32).toString("hex"),
			approvalKey: exportSpki(publicKey),
			window: owned ? "pairing" : "sidecar",
			epoch,
			at: 7,
		}),
	);
	return id;
}
