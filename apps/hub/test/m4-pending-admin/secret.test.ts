import type { OperationRequest } from "@draftyak/protocol/device-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TestDevice } from "../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { Fixture } from "./fixture.ts";

requireLoopbackNetworkGuard();
const { count, envelope, fixture, issueAdmin, native, refusal, refusalOf, refused, row } =
	await import("./fixture.ts");
const { openNativeAdminOperation } = await import("../../src/identity/admin-operations.ts");
const { forgetDeviceOperations, PENDING_ADMIN_TTL_MS } = await import(
	"../../src/identity/pending-admin/records.ts"
);
const { newId } = await import("../../src/kernel/ids.ts");

const SECRET = "DYTEST-one-secret";
const OTHER = "DYTEST-another-one";
const erased = (secret: string): string => "\0".repeat(secret.length);
const stale = refused("STALE");
const unknown = refused("NOT_FOUND");

const fixtures: Fixture[] = [];
async function setup(): Promise<Fixture> {
	const f = await fixture();
	fixtures.push(f);
	return f;
}
afterEach(async () => {
	vi.useRealTimers();
	for (const f of fixtures.splice(0)) await f.close();
});

/** An operation of a kind that takes a secret; the kind itself plays no part here. */
function open(f: Fixture, device: TestDevice = f.device): string {
	const request: OperationRequest = { kind: "account.mode-full", ids: [f.account.account.id] };
	return f.records.open(
		device.peer,
		request,
		() => openNativeAdminOperation(f.operations, device.peer, request),
		true,
	);
}
const hold = (
	f: Fixture,
	id: string,
	secret = SECRET,
	device: TestDevice = f.device,
	takes: boolean | null = true,
): void =>
	f.records.hold(device.peer, id, Buffer.from(secret), () =>
		takes === null ? undefined : () => takes,
	);
/** The hub's own bytes, not a copy of them. */
const kept = (f: Fixture, id: string): Uint8Array => f.records.withSecret(id, (secret) => secret);
const text = (secret: Uint8Array): string => Buffer.from(secret).toString("latin1");

describe("the one secret of an operation", () => {
	it("is kept once, and lets its challenge through only then", async () => {
		const f = await setup();
		const id = open(f);
		expect(refusal(() => kept(f, id))).toEqual(stale);
		expect(refusal(() => issueAdmin(f, id))).toEqual(stale);
		expect(count(f, "native_admin_challenges")).toBe(0);
		expect(row(f, id)?.challenge_id).toBeNull();

		const sent = Buffer.from(SECRET);
		f.records.hold(f.device.peer, id, sent, () => () => true);
		expect(kept(f, id)).not.toBe(sent);
		sent.fill(0);
		expect(text(kept(f, id))).toBe(SECRET);
		expect(refusal(() => hold(f, id, OTHER))).toEqual(stale);
		expect(text(kept(f, id))).toBe(SECRET);

		const secret = kept(f, id);
		await f.accept(f.device, id, envelope(issueAdmin(f, id), f.device));
		expect(text(secret)).toBe(erased(SECRET));
		expect(refusal(() => hold(f, id))).toEqual(stale);
		expect(refusal(() => kept(f, id))).toEqual(stale);
	});

	it("is taken only from the device that asked, for a kind that takes one", async () => {
		const f = await setup();
		const owner = await f.reconfirm("desktop");
		const id = open(f);
		for (const work of [
			() => hold(f, id, SECRET, owner),
			() => hold(f, newId()),
			() => hold(f, id, SECRET, f.device, null),
		])
			expect(refusal(work)).toEqual(unknown);
		expect(refusal(() => hold(f, id, SECRET, f.device, false))).toEqual(refused("INVALID_REQUEST"));
		expect(refusal(() => kept(f, id))).toEqual(stale);
		// Such a kind never reads as merely too late.
		f.time.mono += PENDING_ADMIN_TTL_MS + 1;
		expect(refusal(() => hold(f, id, SECRET, f.device, null))).toEqual(unknown);
		expect(refusal(() => hold(f, id))).toEqual(stale);
	});

	it.each(["mobile", "cli"] as const)("isn't taken from a %s device", async (preset) => {
		const f = await setup();
		const owner = await f.reconfirm(preset);
		const id = open(f, owner);
		for (const target of [id, newId()])
			expect(refusal(() => hold(f, target))).toEqual(refused("DEVICE_REFUSED", "FORBIDDEN"));
		hold(f, id, SECRET, owner);
		expect(text(kept(f, id))).toBe(SECRET);
	});

	it("survives a wrong PIN, which spends only the challenge", async () => {
		const f = await setup();
		const id = open(f);
		hold(f, id);
		const wrong = envelope(issueAdmin(f, id), f.device, "111222");
		expect((await refusalOf(f.challenges.accept(f.device.peer, "admin.v1", wrong))).wire).toBe(
			"PIN_INVALID",
		);
		expect(text(kept(f, id))).toBe(SECRET);
		await f.accept(f.device, id, envelope(issueAdmin(f, id), f.device));
	});

	it.each<[string, (f: Fixture, id: string, device: TestDevice) => unknown, boolean]>([
		["is cancelled", (f, id) => f.records.settle(id), true],
		[
			"is asked for after its time",
			(f, id, device) => {
				f.time.mono += PENDING_ADMIN_TTL_MS + 1;
				expect(refusal(() => f.records.find(device.peer, id))).toEqual(stale);
				// A clock that is set back revives neither of them.
				f.time.mono -= PENDING_ADMIN_TTL_MS + 1;
				expect(refusal(() => f.records.find(device.peer, id))).toEqual(stale);
				expect(refusal(() => hold(f, id, SECRET, device))).toEqual(stale);
			},
			true,
		],
		[
			"loses its device",
			(f, _id, device) => forgetDeviceOperations(f.native.store, native.idOf(device)),
			true,
		],
		["ends with its records", (f) => f.records.lock(), false],
	])("is overwritten once the operation %s", async (_name, end, otherStays) => {
		const f = await setup();
		const second = await f.reconfirm("desktop");
		const id = open(f, second);
		const other = open(f);
		hold(f, id, SECRET, second);
		hold(f, other, OTHER);
		const secrets = [kept(f, id), kept(f, other)] as const;
		await end(f, id, second);
		expect(text(secrets[0])).toBe(erased(SECRET));
		expect(text(secrets[1])).toBe(otherStays ? OTHER : erased(OTHER));
		expect(refusal(() => kept(f, id))).toEqual(stale);
	});

	it("is overwritten when its time is over, though nobody asks again", async () => {
		const f = await setup();
		const id = open(f);
		f.time.mono += 1_000;
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		hold(f, id);
		const secret = kept(f, id);
		vi.advanceTimersByTime(PENDING_ADMIN_TTL_MS - 1_000);
		expect(text(secret)).toBe(SECRET);
		vi.advanceTimersByTime(1);
		expect(text(secret)).toBe(erased(SECRET));
		vi.useRealTimers();
		expect(refusal(() => hold(f, id))).toEqual(stale);
		expect(refusal(() => issueAdmin(f, id))).toEqual(stale);
	});
});
