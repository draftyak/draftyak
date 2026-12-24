import { afterEach, expect, it, vi } from "vitest";
import type { HubSession } from "../../src/lifecycle/session.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { SessionFixture } from "../lifecycle/session-helpers.ts";
import { closeRunning, type EventStream, openStream, runHub } from "./running.ts";
import { prepareStandings, restoreAndConfirm } from "./standings.ts";

requireLoopbackNetworkGuard();
const [{ EVENT_RETENTION_MS, EventLog }, { WorkDatabase }, { sessionFixture }] = await Promise.all([
	import("../../src/events/log.ts"),
	import("../../src/jobs/database.ts"),
	import("../lifecycle/session-helpers.ts"),
]);

const fixtures: SessionFixture[] = [];
afterEach(async () => {
	await closeRunning();
	for (const fixture of fixtures.splice(0)) await fixture.remove();
});
function folder(): SessionFixture {
	const fixture = sessionFixture("draftyak-device-events-");
	fixtures.push(fixture);
	return fixture;
}

const eventId = (value: number): string => String(value).padStart(26, "0");
/** Appends one ID-only event per value, written `age` milliseconds ago. */
function append(session: HubSession, values: readonly number[], age = 0): void {
	const userId = session.devices.currentState().ownerUserId;
	if (!userId) throw new Error("The hub has no owner");
	const database = new WorkDatabase(session.store);
	const log = new EventLog(database, () => Date.now() - age);
	database.write((scope) => {
		for (const value of values)
			log.append(scope, {
				userId,
				accountId: null,
				dataClass: "slack.content",
				kind: "messages.changed",
				ids: [eventId(value)],
			});
	});
}
const stored = (session: HubSession): readonly string[] =>
	session.store.read((db) =>
		db
			.all<{ ids: string }>(
				"SELECT ids FROM main.events WHERE kind='messages.changed' ORDER BY seq",
			)
			.flatMap((row) => JSON.parse(row.ids) as string[]),
	);
const ids = (stream: EventStream): string[] =>
	stream.frames.flatMap((frame) => (frame.type === "event" ? frame.ids : []));
function cursors(stream: EventStream): string[] {
	return stream.frames.flatMap((frame) =>
		frame.type !== "reset" && typeof frame.cursor === "string" ? [frame.cursor] : [],
	);
}
async function received(stream: EventStream, values: readonly number[]): Promise<void> {
	await vi.waitFor(() => expect(ids(stream)).toEqual(values.map(eventId)), { timeout: 8_000 });
}
async function refused(stream: EventStream, reason: string): Promise<void> {
	const only = [{ type: "reset", reason }];
	expect(stream.frames).toEqual(only);
	expect(await stream.closed).toBe(1000);
	expect(stream.frames).toEqual(only);
}

it("resumes where the client stopped, as often as it has to", async () => {
	const fixture = folder();
	const { identities } = await prepareStandings(fixture);
	const { port, session } = await runHub(fixture);
	const first = await openStream(port, identities.mobile);
	append(session, [1]);
	await received(first, [1]);
	const [, afterFirst] = cursors(first);
	await first.close();
	append(session, [2, 3]);
	for (let attempt = 0; attempt < 2; attempt++) {
		const resumed = await openStream(port, identities.mobile, afterFirst);
		await received(resumed, [2, 3]);
		await resumed.close();
	}
});

it("refuses a replayed cursor and keeps the newest one usable", async () => {
	const fixture = folder();
	const { identities } = await prepareStandings(fixture);
	const { port, session } = await runHub(fixture);
	const first = await openStream(port, identities.mobile);
	append(session, [1, 2]);
	await received(first, [1, 2]);
	const [start, middle, newest] = cursors(first) as [string, string, string];
	await first.close();
	await (await openStream(port, identities.mobile, newest)).close();
	await refused(await openStream(port, identities.mobile, middle), "resync_required");
	await refused(await openStream(port, identities.mobile, start), "resync_required");
	append(session, [3]);
	await received(await openStream(port, identities.mobile, newest), [3]);
});

it("refuses a cursor as soon as an event after it is past retention", async () => {
	const fixture = folder();
	const { identities } = await prepareStandings(fixture);
	const { port, session } = await runHub(fixture);
	const first = await openStream(port, identities.mobile);
	const [expired] = cursors(first);
	await first.close();
	append(session, [1], EVENT_RETENTION_MS + 60_000);
	await refused(await openStream(port, identities.mobile, expired), "cursor_expired");
	// The purge hasn't run: the cursor's age alone was enough.
	expect(stored(session)).toEqual([eventId(1)]);
	const fresh = await openStream(port, identities.mobile);
	const [current] = cursors(fresh);
	await fresh.close();
	append(session, [2], EVENT_RETENTION_MS - 60_000);
	await received(await openStream(port, identities.mobile, current), [2]);
});

it("gives a cursor no meaning on another device or after a restore", async () => {
	const fixture = folder();
	const prepared = await prepareStandings(fixture);
	const { cli, mobile } = prepared.identities;
	const { port, session } = await runHub(fixture);
	const first = await openStream(port, mobile);
	const [cursor] = cursors(first);
	await first.close();
	append(session, [1]);
	await refused(await openStream(port, cli, cursor), "resync_required");
	await restoreAndConfirm(fixture, session, prepared, "mobile");
	await refused(await openStream(port, mobile, cursor), "epoch_changed");
	const [renewed] = cursors(await openStream(port, mobile));
	append(session, [2]);
	await received(await openStream(port, mobile, renewed), [2]);
});

it("deletes events past retention once the hub runs", async () => {
	const fixture = folder();
	await prepareStandings(fixture);
	const before = await fixture.open();
	append(
		before,
		Array.from({ length: 150 }, (_, index) => index + 1),
		EVENT_RETENTION_MS + 60_000,
	);
	append(before, [151], EVENT_RETENTION_MS - 60_000);
	expect(stored(before)).toHaveLength(151);
	await before.close();
	const { session } = await runHub(fixture);
	await vi.waitFor(() => expect(stored(session)).toEqual([eventId(151)]), { timeout: 8_000 });
});
