import { createHash, generateKeyPairSync, type KeyObject } from "node:crypto";
import { describe, expect, it } from "vitest";
import * as api from "../src/device-api.ts";
import { CONFIRMATION_PRESETS } from "../src/entities/device.ts";
import { canonicalize } from "../src/jcs.ts";
import { exportSpki, signStatement } from "../src/sign.ts";

interface HubKey {
	readonly privateKey: KeyObject;
	readonly spki: string;
	readonly hub: string;
}
function hubKey(): HubKey {
	const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
	const spki = exportSpki(publicKey);
	const hub = createHash("sha256").update(Buffer.from(spki, "base64url")).digest("hex");
	return { privateKey, spki, hub };
}
function rotation(from: HubKey, to: HubKey, epoch = 1): api.HubKeyRotation {
	const statement = { v: 1, hub: from.hub, epoch, keyUse: "identity", newKey: to.spki, iat: 1 };
	return {
		oldKey: from.spki,
		statement: Buffer.from(canonicalize(statement)).toString("base64url"),
		signature: signStatement("hub-key-rotate.v1", statement, from.privateKey),
	};
}
const chainOf = (keys: readonly HubKey[]): api.HubKeyRotation[] =>
	keys.slice(1).map((key, index) => rotation(keys[index] as HubKey, key));
const MAX = api.HUB_KEY_ROTATIONS_MAX;
const PAGE = api.HUB_KEY_ROTATIONS_PER_ANSWER;

describe("the hub's key changes over the device API", () => {
	const keys = Array.from({ length: 10 }, hubKey) as [HubKey, ...HubKey[]];
	const records = chainOf(keys);
	const server = (keys.at(-1) as HubKey).hub;
	const pinned = { hub: keys[0].hub, epoch: 1, server };
	// What a hub with these records answers.
	const ask = (request: unknown): api.HubKeyRotations | undefined => {
		expect(api.checkRouteRequest("hub-key-rotations", request)).toBe(true);
		const { hub } = request as api.HubKeyRotationsRequest;
		const at = keys.findIndex((key) => key.hub === hub);
		if (at < 0) return undefined;
		const answer = {
			rotations: records.slice(at, at + PAGE),
			more: records.length > at + PAGE,
		};
		expect(
			api.checkRouteResponseBytes("hub-key-rotations", Buffer.from(JSON.stringify(answer))),
		).toBe(true);
		return answer;
	};
	const hubAfter = ({ statement }: api.HubKeyRotation): string => {
		const { newKey } = JSON.parse(Buffer.from(statement, "base64url").toString("utf8"));
		return createHash("sha256").update(Buffer.from(newKey, "base64url")).digest("hex");
	};

	it("lead a device from any earlier key to the present one, answer by answer", () => {
		for (const [index, { hub }] of keys.slice(0, -1).entries()) {
			const followed: api.HubKeyRotation[] = [];
			let answers = 0;
			for (let next = hub, more = true; more; answers++) {
				const answer = ask({ hub: next }) as api.HubKeyRotations;
				// Without the rest, the records so far end at another key than the server's.
				if (followed.length > 0)
					expect(api.checkHubKeyChain(followed, { ...pinned, hub })).toBe(false);
				followed.push(...answer.rotations);
				next = hubAfter(followed.at(-1) as api.HubKeyRotation);
				more = answer.more;
			}
			expect(followed).toHaveLength(records.length - index);
			expect(answers).toBe(Math.ceil(followed.length / PAGE));
			expect(api.checkHubKeyChain(followed, { ...pinned, hub })).toBe(true);
		}
		expect(ask({ hub: server })).toEqual({ rotations: [], more: false });
		expect(ask({ hub: "f".repeat(64) })).toBeUndefined();
	});
	it("hold only complete and in order", () => {
		expect(api.checkHubKeyChain(records, pinned)).toBe(true);
		for (const [index, record] of records.entries()) {
			const without = records.toSpliced(index, 1),
				twice = records.toSpliced(index, 0, record),
				moved = without.toSpliced((index + 1) % records.length, 0, record);
			for (const changed of [without, twice, moved, records.slice(0, index)])
				expect(api.checkHubKeyChain(changed, pinned), `${index}`).toBe(false);
		}
		for (const other of keys.slice(0, -1))
			expect(api.checkHubKeyChain(records, { ...pinned, server: other.hub })).toBe(false);
		for (const other of keys.slice(1))
			expect(api.checkHubKeyChain(records, { ...pinned, hub: other.hub })).toBe(false);
	});
	it("don't lead a device back to the hub that it left with a restore", () => {
		const [old, next] = keys as [HubKey, HubKey];
		// The restored hub has the older key again and a new epoch; the hub before it had moved on.
		const before = [rotation(old, next, 1)];
		const context = { hub: old.hub, server: next.hub };
		expect(api.checkHubKeyChain(before, { ...context, epoch: 1 })).toBe(true);
		expect(api.checkHubKeyChain(before, { ...context, epoch: 2 })).toBe(false);
	});
	it("number at most as many as the hub keeps", { timeout: 240_000 }, () => {
		expect(MAX).toBe(4_096);
		const many = Array.from({ length: MAX + 2 }, hubKey);
		const chain = chainOf(many);
		const to = (count: number) => ({
			hub: (many[0] as HubKey).hub,
			epoch: 1,
			server: (many[count] as HubKey).hub,
		});
		expect(api.checkHubKeyChain(chain.slice(0, MAX), to(MAX))).toBe(true);
		expect(api.checkHubKeyChain(chain, to(MAX + 1))).toBe(false);
	});
	it("fit an answer of the longest records into the route's limit", () => {
		const { responseBytes } = api.DEVICE_API_ROUTES.at(-1) as api.DeviceApiRoute;
		const longest = { oldKey: "x".repeat(122), signature: "x".repeat(86), statement: "" };
		const bytes = (statement: number): number =>
			JSON.stringify({
				rotations: Array(PAGE).fill({ ...longest, statement: "x".repeat(statement) }),
				more: false,
			}).length;
		expect(PAGE).toBe(4);
		expect(responseBytes).toBe(4096);
		expect(bytes(512)).toBeLessThanOrEqual(responseBytes);
	});
	it("are for every confirmed device, whatever its preset, and for no other", () => {
		expect(api.DEVICE_API_ROUTES.at(-1)?.id).toBe("hub-key-rotations");
		const peer = {
			role: "device",
			known: true,
			revoked: false,
			epoch: 1,
			confirmedEpoch: 1,
			sidecarClaim: false,
			bootstrapDone: true,
		};
		for (const capabilities of Object.values(CONFIRMATION_PRESETS)) {
			const device = { ...peer, capabilities };
			expect(api.routeAllows("hub-key-rotations", device)).toBe(true);
			for (const change of [
				{ confirmedEpoch: null, capabilities: [] },
				{ confirmedEpoch: 0 },
				{ revoked: true },
				{ known: false },
				{ role: "host:sms" },
			])
				expect(api.routeAllows("hub-key-rotations", { ...device, ...change })).toBe(false);
		}
	});
	it("never throw on hostile input", () => {
		const throwing = new Proxy([], {
			get() {
				throw Error("hostile");
			},
		});
		for (const value of [undefined, null, 1, "x", {}, throwing, [throwing], [undefined]]) {
			expect(api.checkHubKeyChain(value, pinned)).toBe(false);
			expect(api.checkHubKeyChain(records, value as unknown as typeof pinned)).toBe(false);
		}
	});
});
