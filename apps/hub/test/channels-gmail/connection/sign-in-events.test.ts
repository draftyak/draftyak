import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GMAIL_FLOW_TTL_MS } from "../../../src/channels/gmail/connection/flow-values.ts";
import { EventLog } from "../../../src/events/log.ts";
import {
	NEW_ACCOUNT,
	native,
	type SignInFixture,
	settle,
	signInFixture,
} from "./sign-in-fixture.ts";

let s: SignInFixture;
beforeEach(async () => {
	s = await signInFixture();
});
afterEach(async () => {
	vi.restoreAllMocks();
	await s.close();
});

const EVENTS =
	"SELECT user_id AS userId,account_id AS accountId,data_class AS dataClass,kind,ids FROM main.events ORDER BY seq";
const stored = () => s.rows<Readonly<Record<string, unknown>>>(EVENTS);
/** The account may not exist yet, so its id is only among the ids, and nothing else is told. */
const about = (accountId: string) => ({
	userId: native.owner(s.f),
	accountId: null,
	dataClass: "gmail.metadata",
	kind: "accounts.changed",
	ids: JSON.stringify([accountId]),
});
const phase = (): string | undefined =>
	s.rows<{ phase: string }>(
		"SELECT phase FROM main.gmail_connection_flows ORDER BY generation DESC LIMIT 1",
	)[0]?.phase;

it("tells the app of every stored step of a flow, by ids alone", async () => {
	const { id, accountId } = s.signIn.start(s.device.peer, NEW_ACCOUNT);
	const events = (count: number) => Array(count).fill(about(accountId));
	expect(stored()).toEqual(events(1));
	// These two steps are the app's own and answered at once.
	const state = s.toGoogle(id);
	expect(stored()).toEqual(events(1));
	s.relay(id, state);
	expect([phase(), stored()]).toEqual(["exchanging", events(2)]);
	await settle();
	expect([phase(), stored()]).toEqual(["review", events(3)]);
	s.signIn.cancel(s.device.peer, { flowId: id });
	expect([phase(), stored()]).toEqual(["failed", events(4)]);
	await settle();
	expect(s.now().cleanup).toBe("revoked");
	expect(stored()).toEqual(events(5));
	s.signIn.cancel(s.device.peer, { flowId: id });
	await settle();
	expect(stored()).toEqual(events(5));
});

it("tells of an end that nobody asked for, once", async () => {
	s.google.exchange.mockResolvedValueOnce({ kind: "refused" });
	const refused = await s.signInAs();
	expect(refused).toMatchObject({ reason: "exchange-failed", cleanup: "none" });
	expect(stored()).toEqual(Array(3).fill(about(refused.accountId)));

	const { accountId } = s.signIn.start(s.device.peer, NEW_ACCOUNT);
	s.clock.advance(GMAIL_FLOW_TTL_MS);
	await settle();
	expect([phase(), s.now().reason]).toEqual(["failed", "expired"]);
	expect(stored().slice(3)).toEqual(Array(2).fill(about(accountId)));
});

it("tells of a flow that an earlier process left behind", async () => {
	const { accountId } = s.signIn.start(s.device.peer, NEW_ACCOUNT);
	await s.signIn.close();
	expect(stored()).toHaveLength(1);
	s.signIn = s.open();
	expect(s.now()).toMatchObject({ accountId, reason: "interrupted" });
	expect(stored()).toEqual(Array(2).fill(about(accountId)));
	await s.signIn.close();
	s.signIn = s.open();
	expect(stored()).toHaveLength(2);
});

it("moves on together with its event or not at all", async () => {
	const failing = () =>
		vi.spyOn(EventLog.prototype, "append").mockImplementationOnce(() => {
			throw new Error("DYTEST full");
		});
	failing();
	expect(() => s.signIn.start(s.device.peer, NEW_ACCOUNT)).toThrow("UNAVAILABLE");
	expect([phase(), stored()]).toEqual([undefined, []]);

	const { id } = s.signIn.start(s.device.peer, NEW_ACCOUNT);
	const state = s.toGoogle(id);
	failing();
	expect(s.relay(id, state)).toMatchObject({ phase: "failed", reason: "store-failed" });
	expect(s.google.exchange).not.toHaveBeenCalled();
	expect(phase()).toBe("failed");
});
