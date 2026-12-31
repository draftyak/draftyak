import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import { FakeClock, settle } from "../kernel/fake-clock.ts";
import type { DeviceHub, PairedDevice } from "./fixture.ts";

requireLoopbackNetworkGuard();
const [
	{ deviceHub, PIN, WRONG_PIN },
	{ seedItem, storedItem },
	{ openHubControl },
	{ nativeBackupRecovery },
	{ formatRecoveryCode, generateRecoveryCode },
	{ newId },
	{ draftyak: runIn },
	{ seedDevice },
] = await Promise.all([
	import("./fixture.ts"),
	import("./outbox-rows.ts"),
	import("../../src/lifecycle/hub-control.ts"),
	import("../../src/lifecycle/session.ts"),
	import("../../src/recovery/recovery-code.ts"),
	import("../../src/kernel/ids.ts"),
	import("../support/draftyak.ts"),
	import("./device-rows.ts"),
]);

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const DESKTOP = ["read", "draft", "organize", "approve", "admin"];
const other = (sas: string): string => (sas === "000000" ? "000001" : "000000");

describe("the command line at the hub's own computer", { concurrent: false }, () => {
	let hub: DeviceHub;
	let clock: FakeClock;
	let control: Awaited<ReturnType<typeof openHubControl>>;

	const draftyak = (words: string[], ...answers: string[]) =>
		runIn(hub.transport.dir, words, ...answers);
	const enroll = async (): Promise<string> => {
		const bytes = generateRecoveryCode();
		const code = formatRecoveryCode(bytes);
		await nativeBackupRecovery(hub.session).enroll(bytes);
		return code;
	};
	/** Lets the hub run, one timer at a time. */
	const run = async (ms: number): Promise<void> => {
		for (let left = ms; left > 0; left -= 15_000) {
			clock.advance(Math.min(15_000, left));
			await settle(1);
		}
	};

	beforeEach(async () => {
		clock = new FakeClock(Date.now());
		hub = await deviceHub({ clock });
		control = await openHubControl(hub.session, { version: "0.4.0" });
	});
	afterEach(async () => {
		await control.close();
		await hub.close();
	});

	it("says what the hub does without any content", async () => {
		expect(await draftyak(["status"])).toEqual({
			exit: 0,
			text: "The hub is running.\nVersion 0.4.0\nNo recovery is under way.\n",
		});
		await control.close();
		expect(await draftyak(["status"])).toEqual({
			exit: 1,
			text: expect.stringContaining("The hub of this data folder isn't running"),
		});
	});

	it("confirms a device with its digits and the PIN, for reading and drafting only", async () => {
		const device = await hub.pair();
		const pending = await draftyak(["device", "pending", device.id]);
		expect(pending.exit).toBe(0);
		expect(pending.text).toContain(`Its digits: ${device.sas}\n`);
		const words = ["device", "confirm", device.id];
		const before = hub.audit();
		for (const [answers, exit, text] of [
			[["no"], 1, "Nothing was changed."],
			[["", "yess", "no"], 1, "Nothing was changed."],
			[["yes", other(device.sas), PIN], 1, "The digits don't match the hub's."],
			[["yes", "12345", PIN], 1, "That isn't what was asked for."],
		] as const) {
			const refused = await draftyak(words, ...answers);
			expect(refused).toMatchObject({ exit, text: expect.stringContaining(text) });
			expect(refused.text).not.toContain(device.sas);
		}
		expect(hub.audit()).toEqual(before);
		const wrong = await draftyak(words, "yes", device.sas, WRONG_PIN);
		expect(wrong).toMatchObject({ exit: 1, text: expect.stringContaining("The PIN is wrong.") });
		expect(wrong.text).not.toContain(WRONG_PIN);
		expect(hub.held(device)).toEqual([]);

		const done = await draftyak(words, "yes", device.sas, PIN);
		expect(done).toMatchObject({ exit: 0, text: expect.stringContaining("Confirmed.") });
		expect(done.text).not.toContain(PIN);
		expect(hub.held(device)).toEqual(["read", "draft"]);
		expect(await draftyak(words)).toMatchObject({
			exit: 1,
			text: expect.stringContaining("isn't waiting for confirmation"),
		});
	});

	it("lists the devices, and as many as one answer holds whatever their names", async () => {
		const device = await hub.pair();
		const listed = await draftyak(["device", "list"]);
		expect(listed.exit).toBe(0);
		expect(listed.text).toMatch(
			new RegExp(
				`^${hub.owner.id}\n  desktop app, confirmed, can approve, paired .*\n  calls itself "DYTEST.*"\n${device.id}\n  waiting for confirmation, can't approve, paired .*\n  calls itself "DYTEST.*"\n$`,
			),
		);
		for (let count = 0; count < 33; count++) seedDevice(hub, "\u{1d49c}".repeat(64));
		const { exit, text } = await draftyak(["device", "list"]);
		expect(exit).toBe(0);
		expect(text.match(/^[0-9A-Z]{26}$/gm)).toHaveLength(32);
		expect(text).toContain("\nThere are more.");
	});

	it("revokes a device but never the last approver", async () => {
		const device = await hub.pair();
		await draftyak(["device", "confirm", device.id], "yes", device.sas, PIN);
		expect(await draftyak(["device", "revoke", device.id], "n", "no")).toMatchObject({ exit: 1 });
		expect(hub.held(device)).toEqual(["read", "draft"]);
		expect(await draftyak(["device", "revoke", device.id], "yes")).toMatchObject({
			exit: 0,
			text: expect.stringContaining("Messages that need approval again: 0."),
		});
		expect(hub.held(device)).toEqual([]);
		expect(await draftyak(["device", "revoke", device.id], "yes")).toMatchObject({
			exit: 0,
			text: expect.stringContaining("It was revoked before."),
		});
		expect(await draftyak(["device", "revoke", hub.owner.id], "yes")).toMatchObject({
			exit: 1,
			text: expect.stringContaining("This is the only device that can approve."),
		});
		expect(hub.held(hub.owner)).toEqual(DESKTOP);
		expect(await draftyak(["device", "revoke", newId(Date.now())], "yes")).toMatchObject({
			exit: 1,
			text: expect.stringContaining("The hub doesn't know this device."),
		});
	});

	it("cancels a message that waits, but not one that is being sent", async () => {
		const [waiting, sending] = [
			seedItem(hub, "SCHEDULED", hub.owner.id),
			seedItem(hub, "SENDING", hub.owner.id),
		];
		expect(await draftyak(["cancel", waiting.outbox])).toEqual({
			exit: 0,
			text: "Cancelled. It won't be sent and is a draft again.\n",
		});
		expect(storedItem(hub, waiting)).toMatchObject({ state: "CANCELLED", locked: false });
		expect(await draftyak(["cancel", waiting.outbox])).toEqual({
			exit: 0,
			text: "It was cancelled before. It won't be sent.\n",
		});
		expect(await draftyak(["cancel", sending.outbox])).toEqual({
			exit: 1,
			text: "This message is already being sent, so it can't be cancelled.\n",
		});
		expect(storedItem(hub, sending)).toMatchObject({ state: "SENDING", approval: "consumed" });
		expect(await draftyak(["cancel", newId(Date.now())])).toEqual({
			exit: 1,
			text: "The hub doesn't know this message.\n",
		});
	});

	it("answers a locked hub's status and nothing else", async () => {
		const device = await hub.pair();
		const item = seedItem(hub, "SCHEDULED", hub.owner.id);
		await hub.session.close();
		expect(await draftyak(["status"])).toEqual({
			exit: 0,
			text: "The hub is running and locked.\nVersion 0.4.0\n",
		});
		for (const words of [
			["cancel", item.outbox],
			["device", "list"],
			["device", "pending", device.id],
			["device", "confirm", device.id],
			["recovery", "start"],
			["recovery", "status"],
			["recovery", "pair"],
			["recovery", "cancel"],
			["recovery", "complete", device.id],
		])
			expect(await draftyak(words)).toEqual({
				exit: 1,
				text: "The hub is locked. Unlock it in the app first.\n",
			});
		expect(await draftyak(["device", "revoke", device.id], "yes")).toMatchObject({
			exit: 1,
			text: expect.stringContaining("The hub is locked."),
		});
	});

	it("starts, stops and completes a recovery for a device that is paired already", async () => {
		// Only the hub's clock moves here, so the digits stay fresh. After a real wait they have ended.
		const device: PairedDevice = await hub.pair();
		expect(
			await draftyak(["recovery", "start"], formatRecoveryCode(generateRecoveryCode())),
		).toEqual({ exit: 1, text: expect.stringContaining("This hub has no recovery code.") });
		const code = await enroll();
		const wrong = formatRecoveryCode(generateRecoveryCode());
		expect(await draftyak(["recovery", "start"], wrong)).toMatchObject({
			exit: 1,
			text: expect.stringContaining("The recovery code is wrong."),
		});
		expect(await draftyak(["recovery", "status"])).toEqual({
			exit: 0,
			text: "No recovery is under way.\n",
		});
		const start = await draftyak(["recovery", "start"], code);
		expect(start).toMatchObject({ exit: 0, text: expect.stringContaining("another 24 h 0 min.") });
		for (const secret of [code, code.replaceAll("-", ""), code.slice(0, 9)])
			expect(start.text).not.toContain(secret);
		await run(90 * MINUTE);
		const under = "A recovery is under way. Its wait is over once the hub has run for another";
		expect(await draftyak(["recovery", "status"])).toEqual({
			exit: 0,
			text: expect.stringContaining(`${under} 22 h 30 min.\nAfter the wait:\n`),
		});
		expect((await draftyak(["status"])).text).toContain(`${under} 22 h 30 min.\n`);
		expect(await draftyak(["recovery", "cancel"])).toEqual({
			exit: 0,
			text: "The recovery is stopped.\n",
		});
		expect(await draftyak(["recovery", "cancel"])).toEqual({
			exit: 0,
			text: "No recovery was under way.\n",
		});

		const complete = ["recovery", "complete", device.id];
		expect(await draftyak(complete, "yes", device.sas, code)).toMatchObject({
			exit: 1,
			text: expect.stringContaining("No recovery is under way."),
		});
		await draftyak(["recovery", "start"], code.toLowerCase());
		expect(await draftyak(complete, "yes", device.sas, code)).toMatchObject({
			exit: 1,
			text: expect.stringContaining("The recovery is still waiting."),
		});
		// The device that got lost can go as soon as a recovery is under way.
		expect(await draftyak(["device", "revoke", hub.owner.id], "yes")).toMatchObject({ exit: 0 });
		await run(DAY);
		expect(await draftyak(["recovery", "status"])).toEqual({
			exit: 0,
			text: expect.stringContaining("A recovery is under way and its wait is over.\n"),
		});
		expect(await draftyak(complete, "yes", other(device.sas), code)).toMatchObject({ exit: 1 });
		expect(await draftyak(complete, "yes", device.sas, wrong)).toMatchObject({ exit: 1 });
		expect(await draftyak(complete, "no")).toMatchObject({ exit: 1 });
		expect(hub.held(device)).toEqual([]);
		const done = await draftyak(complete, "yes", device.sas, code);
		expect(done).toMatchObject({
			exit: 0,
			text: expect.stringContaining("That device can approve now."),
		});
		expect(done.text).not.toContain(code);
		expect(hub.held(device)).toEqual(DESKTOP);
	});
});
