import { createHash, generateKeyPairSync, type KeyObject } from "node:crypto";
import type { HubKeyRotation } from "../src/device-api.ts";
import { canonicalize } from "../src/jcs.ts";
import { exportSpki, signStatement } from "../src/sign.ts";

export interface HubKey {
	readonly privateKey: KeyObject;
	readonly spki: string;
	readonly hub: string;
}
export function hubKey(): HubKey {
	const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
	const spki = exportSpki(publicKey);
	const hub = createHash("sha256").update(Buffer.from(spki, "base64url")).digest("hex");
	return { privateKey, spki, hub };
}
export function rotation(from: HubKey, to: HubKey, epoch = 1): HubKeyRotation {
	const statement = { v: 1, hub: from.hub, epoch, keyUse: "identity", newKey: to.spki, iat: 1 };
	return {
		oldKey: from.spki,
		statement: Buffer.from(canonicalize(statement)).toString("base64url"),
		signature: signStatement("hub-key-rotate.v1", statement, from.privateKey),
	};
}
export const chainOf = (keys: readonly HubKey[]): HubKeyRotation[] =>
	keys.slice(1).map((key, index) => rotation(keys[index] as HubKey, key));
