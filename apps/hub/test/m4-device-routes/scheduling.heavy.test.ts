import { isDeepStrictEqual } from "node:util";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { ScheduledSendPage } from "../../src/api/scheduling-outbox.ts";
import type { HubSession } from "../../src/lifecycle/session.ts";
import type { TestDevice } from "../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { SessionFixture } from "../lifecycle/session-helpers.ts";
import type { ClaimHooks } from "../m4-scheduling/scheduling-fixture.ts";
import type { ExpiryFixture } from "../outbox/scheduler-expiry-fixture.ts";
import { closeRunning, runHub } from "./running.ts";
import {
	answer,
	http,
	type PreparedStandings,
	prepareStandings,
	reply,
	type Standing,
	upgrade,
} from "./standings.ts";

requireLoopbackNetworkGuard();
const [
	{ SCHEDULED_PAGE_SIZE },
	{ nativeListenerEndpoints },
	{ removeDeviceBind },
	{ device },
	{ closeSessionTransport, sessionFixture, sessionTransport },
	{ changeListeners, heldPort },
	{ advanceTo, attempts, claimPort, claimRequest, stored },
	{ expiryFixture },
] = await Promise.all([
	import("../../src/api/scheduling-outbox.ts"),
	import("../../src/authz/native-peer.ts"),
	import("../../src/identity/device-pairing/listener-changes.ts"),
	import("../authz/native-fixture.ts"),
	import("../lifecycle/session-helpers.ts"),
	import("../m4-pairing/admin-listeners.ts"),
	import("../m4-scheduling/scheduling-fixture.ts"),
	import("../outbox/scheduler-expiry-fixture.ts"),
]);

const NOTICE = "/api/v1/scheduling/notice";
const SENDS = "/api/v1/scheduling/outbox";
const cancelPath = (id: string): string => `${SENDS}/${id}/cancel`;

let fixture: SessionFixture;
let prepared: PreparedStandings;
let port: number;
let session: HubSession;
let sends: ExpiryFixture;

/** Runs the hub, whose own desktop then proposes and approves real sends in the hub's store. */
async function start(): Promise<void> {
	({ port, session } = await runHub(fixture));
	const { ownerUserId } = session.devices.currentState();
	if (!ownerUserId) throw new Error("The hub has no owner");
	const native = await sessionTransport(session, fixture.key(), fixture.folder);
	native.ownerUserId = ownerUserId;
	const desktop = await device(native, prepared.identities.desktop as TestDevice);
	desktop.id = prepared.ids.desktop;
	sends = await expiryFixture({
		host: { native, device: desktop, close: () => closeSessionTransport(native) },
	});
}
async function stop(): Promise<void> {
	await sends?.close();
	await closeRunning();
}

beforeAll(async () => {
	fixture = sessionFixture("draftyak-device-scheduling-");
	prepared = await prepareStandings(fixture);
	await start();
});
afterAll(async () => {
	await stop();
	await fixture?.remove();
});

async function ask(
	standing: Standing,
	method: string,
	target: string,
	headers: readonly string[] = [],
	to = port,
): Promise<{ readonly status: number; readonly body: unknown }> {
	const bytes = http(to, method, target, headers);
	const { status, body } = await reply(to, prepared.identities[standing], bytes);
	return { status: Number(status), body: JSON.parse(body) };
}
const listPath = (afterId?: string | null): string =>
	afterId ? `${SENDS}?afterId=${afterId}` : SENDS;
async function page(afterId?: string | null): Promise<ScheduledSendPage> {
	const { status, body } = await ask("cli", "GET", listPath(afterId));
	expect(status).toBe(200);
	return body as ScheduledSendPage;
}
const idsOf = ({ sends: listed }: ScheduledSendPage): string[] => listed.map(({ item }) => item.id);

const cancel = (standing: Standing, id: string) => ask(standing, "POST", cancelPath(id));
const cancelled = (outboxId: string) => ({
	status: 200,
	body: { outboxId, outcome: "cancelled", state: "CANCELLED", stateReason: null },
});
const unchanged = (outboxId: string, state: string) => ({
	status: 200,
	body: { outboxId, outcome: "unchanged", state, stateReason: null },
});
const refused = { status: 403, body: { code: "FORBIDDEN" } };
const operations = (id: string) =>
	[
		["GET", NOTICE],
		["PUT", NOTICE],
		["GET", SENDS],
		["POST", cancelPath(id)],
	] as const;

it("lists more scheduled sends than one page holds, from a cursor that never moves by itself", async () => {
	// No scheduler runs, so the hub claims neither one nor its holds.
	const hub = {
		scheduling: { mode: "service", scheduler: "unavailable", syncPaused: false },
		holdsKnown: false,
	};
	const none = { ...hub, sends: [], nextId: null };
	expect(await page()).toEqual(none);
	const ids: string[] = [];
	for (let count = 0; count < SCHEDULED_PAGE_SIZE + 2; count += 1)
		ids.push((await sends.approve("at")).id);
	ids.sort();
	const first = await page();
	expect(first).toMatchObject(hub);
	expect(idsOf(first)).toEqual(ids.slice(0, SCHEDULED_PAGE_SIZE));
	expect(first.nextId).toBe(ids[SCHEDULED_PAGE_SIZE - 1]);
	const last = await page(first.nextId);
	expect(idsOf(last)).toEqual(ids.slice(SCHEDULED_PAGE_SIZE));
	expect(last.nextId).toBeNull();
	expect(await page(first.nextId)).toEqual(last);
	// The cursor is a position, so it still works once the send it names is gone.
	expect(await cancel("desktop", String(first.nextId))).toEqual(cancelled(String(first.nextId)));
	expect(await page(first.nextId)).toEqual(last);
	expect(await page(ids.at(-1))).toEqual(none);
});

it("takes one canonical cursor on the list and no other query anywhere", async () => {
	const id = "01JAZ3W3B6Q8M2V0G5T9K4X7RH";
	expect((await ask("cli", "GET", `${SENDS}?afterId=${id}`)).status).toBe(200);
	for (const query of [
		"",
		"afterId",
		"afterId=",
		"afterId=x",
		`afterId=${id.toLowerCase()}`,
		`afterId=${id}%20`,
		`afterId=${id}&afterId=${id}`,
		`afterId=${id}&limit=1`,
		`limit=1&afterId=${id}`,
		`AfterId=${id}`,
		`afterId=${id}${"0".repeat(4096)}`,
	])
		expect(
			await answer(port, prepared.identities.desktop, http(port, "GET", `${SENDS}?${query}`)),
			query.slice(0, 80),
		).toBe("400 INVALID_REQUEST");
	for (const [method, target] of [
		["GET", NOTICE],
		["PUT", NOTICE],
		["POST", cancelPath(id)],
	] as const)
		expect(await ask("desktop", method, `${target}?afterId=${id}`), target).toEqual({
			status: 404,
			body: { code: "NOT_FOUND" },
		});
});

it("opens no WebSocket on a scheduling path, not even for a device that may read it", async () => {
	for (const target of [NOTICE, SENDS])
		for (const [standing, expected] of [
			["unknown", "403 FORBIDDEN"],
			["pending", "403 FORBIDDEN"],
			["desktop", "400"],
		] as const) {
			const bytes = upgrade(port).replace("/device/v1/events", target);
			expect(await answer(port, prepared.identities[standing], bytes), standing).toBe(expected);
		}
});

it("keeps the first acknowledgement over a restart and approves nothing with it", async () => {
	const { id: waiting } = sends.base.proposal();
	const before = stored(sends);
	expect(await ask("cli", "GET", NOTICE)).toEqual({ status: 200, body: { acknowledgedAt: null } });
	const earliest = Date.now();
	const first = await ask("desktop", "PUT", NOTICE);
	const { acknowledgedAt } = first.body as { acknowledgedAt: number };
	expect(first.status).toBe(200);
	expect(acknowledgedAt).toBeGreaterThanOrEqual(earliest);
	expect(acknowledgedAt).toBeLessThanOrEqual(Date.now());
	expect(stored(sends)).toEqual(before);
	await stop();
	await start();
	expect(await ask("mobile", "GET", NOTICE)).toEqual(first);
	expect(await ask("desktop", "PUT", NOTICE, ["Content-Length: 0"])).toEqual(first);
	expect(stored(sends)).toEqual(before);
	expect(sends.read(waiting)?.state).toBe("PENDING_APPROVAL");
});

it.each(["desktop", "cli"] as const)(
	"hands a draft back when the %s cancels, once and without a PIN",
	async (standing) => {
		const { id, binding } = await sends.approve("at");
		expect(sends.revisions.current(binding).lockId).not.toBeNull();
		expect(await ask(standing, "POST", cancelPath(id), ["Content-Length: 0"])).toEqual(
			cancelled(id),
		);
		expect(sends.read(id)?.state).toBe("CANCELLED");
		expect(sends.revisions.current(binding).lockId).toBeNull();
		const settled = stored(sends);
		for (const again of ["desktop", "cli"] as const)
			expect(await cancel(again, id)).toEqual(unchanged(id, "CANCELLED"));
		expect(stored(sends)).toEqual(settled);
	},
);

it("ends a send once when several cancellations arrive together", async () => {
	const { id, binding } = await sends.approve("at");
	const { audit } = stored(sends);
	const answers = await Promise.all(
		(["desktop", "cli", "desktop", "cli"] as const).map((standing) => cancel(standing, id)),
	);
	const late = unchanged(id, "CANCELLED");
	expect(answers.filter((answer) => !isDeepStrictEqual(answer, late))).toEqual([cancelled(id)]);
	const written = stored(sends).audit.slice(audit.length) as { readonly action: string }[];
	expect(written.filter(({ action }) => action === "outbox.cancelled")).toHaveLength(1);
	expect(sends.revisions.current(binding).lockId).toBeNull();
});

it("changes nothing for a device that may not, or for a request that carries a body", async () => {
	const { id } = await sends.approve("at");
	const notice = await ask("desktop", "GET", NOTICE);
	const before = stored(sends);
	for (const standing of ["unknown", "revoked", "pending", "stale"] as const)
		for (const [method, target] of operations(id))
			expect(await ask(standing, method, target), `${standing} ${target}`).toEqual(refused);
	expect(await cancel("mobile", id)).toEqual(refused);
	for (const standing of ["cli", "mobile"] as const)
		expect(await ask(standing, "PUT", NOTICE), standing).toEqual(refused);
	for (const [method, target, body] of [
		["POST", cancelPath(id), "{}"],
		["POST", cancelPath(id), `"${"x".repeat(4096)}"`],
		["PUT", NOTICE, '{"acknowledgedAt":1}'],
		["GET", NOTICE, "{}"],
		["GET", SENDS, "{}"],
	] as const)
		expect(
			await answer(port, prepared.identities.desktop, http(port, method, target, [], body)),
			`${method} ${target}`,
		).toBe("400 INVALID_REQUEST");
	for (const [method, target] of [
		["GET", cancelPath(id)],
		["PUT", cancelPath(id)],
		["DELETE", cancelPath(id)],
		["POST", NOTICE],
		["POST", SENDS],
		["POST", cancelPath(id.toLowerCase())],
		["POST", cancelPath("not-an-id")],
	] as const)
		expect(await ask("desktop", method, target), `${method} ${target}`).toEqual({
			status: 400,
			body: { code: "INVALID_REQUEST" },
		});
	expect(stored(sends)).toEqual(before);
	expect(await ask("desktop", "GET", NOTICE)).toEqual(notice);
	expect(await cancel("desktop", id)).toEqual(cancelled(id));
});

it("holds to the same rules at another address where an admin lets devices connect", async () => {
	const { id } = await sends.approve("at");
	const { port: other, release } = await heldPort();
	await release();
	const there = (standing: Standing, method: string, target: string) =>
		ask(standing, method, target, [], other);
	const listening = () => nativeListenerEndpoints(session.devices);
	const own = listening();
	const bind = { kind: "bind", address: "127.0.0.1", port: other } as const;
	const added = await changeListeners(session, bind);
	try {
		await vi.waitFor(() => expect(listening()).toEqual([...own, `127.0.0.1:${other}`]), 8_000);
		const before = stored(sends);
		for (const standing of ["unknown", "pending"] as const)
			for (const [method, target] of operations(id))
				expect(await there(standing, method, target), `${standing} ${target}`).toEqual(refused);
		expect(await there("mobile", "POST", cancelPath(id))).toEqual(refused);
		expect(await there("cli", "PUT", NOTICE)).toEqual(refused);
		expect(await there("mobile", "GET", NOTICE)).toEqual(await ask("mobile", "GET", NOTICE));
		// The newest send is on the last page.
		const { nextId } = await page();
		const listed = await there("cli", "GET", listPath(nextId));
		expect(listed).toEqual({ status: 200, body: await page(nextId) });
		expect(idsOf(listed.body as ScheduledSendPage)).toContain(id);
		expect(stored(sends)).toEqual(before);
		expect(await there("desktop", "POST", cancelPath(id))).toEqual(cancelled(id));
		expect(await cancel("cli", id)).toEqual(unchanged(id, "CANCELLED"));
	} finally {
		session.store.write((tx) => removeDeviceBind(session, tx, added, { kind: "cli" }));
	}
	await vi.waitFor(() => expect(listening()).toEqual(own), 8_000);
});

it("ends every send once, whenever a cancellation meets its claim", async () => {
	/** An approved send whose time has come. */
	async function due() {
		const { id } = await sends.approve("at");
		const request = claimRequest(sends, id);
		advanceTo(sends, Math.max(sends.base.time.wall, request.window.notBefore + 1_000));
		const claim = (hooks?: ClaimHooks) =>
			claimPort(sends, hooks).claim(request, new AbortController().signal);
		return { id, claim };
	}
	const lost = { kind: "refused", reason: "state" };

	const early = await due();
	expect(await cancel("desktop", early.id)).toEqual(cancelled(early.id));
	expect(await early.claim()).toEqual(lost);

	const reading = await due();
	let during: unknown;
	const read = async () => {
		during = await cancel("cli", reading.id);
	};
	expect(await reading.claim({ read })).toEqual(lost);
	expect(during).toEqual(cancelled(reading.id));

	const held = await due();
	let behind: ReturnType<typeof cancel> | undefined;
	const holding = () => {
		behind = cancel("desktop", held.id);
	};
	expect(await held.claim({ holding })).toMatchObject({ kind: "claimed" });
	expect(await behind).toEqual(unchanged(held.id, "SENDING"));

	const started = await due();
	expect(await started.claim()).toMatchObject({ kind: "claimed" });
	for (const standing of ["desktop", "cli"] as const)
		expect(await cancel(standing, started.id)).toEqual(unchanged(started.id, "SENDING"));

	for (const { id } of [early, reading]) expect(attempts(sends, id)).toEqual([]);
	for (const { id } of [held, started]) expect(attempts(sends, id)).toEqual(["ISSUED"]);
});
