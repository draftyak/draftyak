import { type PairingPayload, PairingResult } from "@draftyak/protocol/pairing";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ExtensionLogEntry } from "../../src/extensions/registry.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import { FakeClock } from "../kernel/fake-clock.ts";
import type { DeviceHub } from "../m4-confirmation/fixture.ts";
import type { FakeDevice } from "../support/fake-device/client.ts";

requireLoopbackNetworkGuard();
const [
	{ decodePairingPayload, pairingEkm, pairingSas },
	{ candidateRequest, exchange },
	{ pairingExchange },
	{ deviceHub },
	{ changeListeners, heldPort },
	{ askControl },
	{ draftyak },
	{ openFakeDevice },
	{ answered, ask, enrollRecovery, RECOVERY, refused, run },
] = await Promise.all([
	import("@draftyak/protocol/pairing"),
	import("../api/device/route-helpers.ts"),
	import("../identity/original-session-admin-fixture.ts"),
	import("../m4-confirmation/fixture.ts"),
	import("../m4-pairing/admin-listeners.ts"),
	import("../support/control-client.ts"),
	import("../support/draftyak.ts"),
	import("../support/fake-device/client.ts"),
	import("./asking.ts"),
]);

const HOUR = 60 * 60_000;
const VERSION = "0.4.0";

let hub: DeviceHub;
let clock: FakeClock;
let code: string;
let folder: string;
const logged: ExtensionLogEntry[] = [];
/** What the refused commands showed. */
const elsewhere: string[] = [];
beforeEach(async () => {
	clock = new FakeClock(Date.now());
	hub = await deviceHub({ clock, log: (entry) => logged.push(entry) });
	code = await enrollRecovery(hub.session);
	folder = hub.transport.dir;
});
afterEach(async () => {
	logged.length = 0;
	elsewhere.length = 0;
	await hub.close();
});

async function draft(words: string[], ...answers: string[]): Promise<string> {
	const { exit, text } = await draftyak(folder, words, ...answers);
	expect({ words, exit, text }).toMatchObject({ exit: 0 });
	return text;
}
async function refuses(words: string[], ...answers: string[]): Promise<string> {
	const { exit, text } = await draftyak(folder, words, ...answers);
	expect({ words, exit, text }).toMatchObject({ exit: 1 });
	elsewhere.push(text);
	return text;
}
/** The code that stands alone on its line, and what it says. The five minutes are real ones. */
function shown(opened: string): { readonly pairingCode: string } & PairingPayload {
	const pairingCode = opened.split("\n").find((line) => line.startsWith("draftyak-pair:v1:"));
	if (!pairingCode) return expect.unreachable("no pairing code was shown");
	return { pairingCode, ...decodePairingPayload(pairingCode, Date.now()) };
}

/** Pairs a new device as its app does, and returns its id and the digits on its screen. */
async function pair(
	port: number,
	phone: FakeDevice,
	pairingCode: string,
): Promise<{ readonly id: string; readonly sas: string }> {
	const { claim, reveal } = pairingExchange(phone, pairingCode);
	const claimed = await exchange(phone, candidateRequest(port, "claim", claim), true);
	const { deviceId, nh } = PairingResult.parse(JSON.parse(claimed.body.toString("utf8")));
	const { pid, nd } = JSON.parse(reveal.toString("utf8")) as { pid: string; nd: string };
	const sas = pairingSas(
		pairingEkm(phone.socket, pid),
		Buffer.from(nd, "base64url"),
		Buffer.from(nh, "base64url"),
	);
	expect((await exchange(phone, candidateRequest(port, "reveal", reveal))).status).toBe(204);
	return { id: deviceId, sas };
}

it("replaces the lost last approver with nothing but commands at the hub's computer", async () => {
	const lost = hub.owner;
	let secret = "";
	await hub.serve(async ({ port, session }) => {
		expect(await draft(["device", "list"])).toContain(
			`${lost.id}\n  desktop app, confirmed, can approve,`,
		);
		expect(await refuses(["recovery", "pair"])).toBe("No recovery is under way.\n");
		const started = await draft(["recovery", "start", lost.id], "yes", code);
		expect(started).toContain("another 24 h 0 min.");
		expect(await ask(port, lost.client, "GET", RECOVERY)).toEqual(refused("403", "FORBIDDEN"));
		expect(await draft(["device", "list"])).toContain(
			`${lost.id}\n  desktop app, revoked, can't approve,`,
		);

		await run(clock, 23 * HOUR);
		expect(await draft(["recovery", "status"])).toContain("another 1 h 0 min.");
		expect(await refuses(["recovery", "pair"])).toContain("The recovery is still waiting.");
		await run(clock, HOUR);
		expect(await draft(["recovery", "status"])).toContain("its wait is over.\nAfter the wait:");

		const opened = await draft(["recovery", "pair"], "yes");
		const { pairingCode, addr, exp, hid, sec } = shown(opened);
		secret = sec;
		expect({ addr, hid }).toEqual({ addr: [`127.0.0.1:${port}`], hid: session.hid });
		expect(exp - Date.now()).toBeGreaterThan(0);
		expect(exp - Date.now()).toBeLessThanOrEqual(5 * 60_000);
		expect(opened).toContain(`shows this ID of the hub: ${session.hubId}\n`);
		expect(opened).toContain("Only the app on this computer can use it");
		for (const word of ["pair", "pair-here"])
			expect(await refuses(["recovery", word], "yes")).toContain(
				"This recovery has had its only pairing window.",
			);
		const again = await askControl(
			`${folder}/run`,
			JSON.stringify({ v: 1, command: "recovery.pair", input: {} }),
		);
		expect(again).toEqual({ v: 1, ok: false, code: "RECOVERY_WINDOW_USED" });

		const phone = await openFakeDevice({ port, hid });
		const { id, sas } = await pair(port, phone, pairingCode);
		const listed = await draft(["device", "list"]);
		expect(/^([0-9A-Z]{26})\n {2}waiting for confirmation/m.exec(listed)?.[1]).toBe(id);
		expect(await draft(["recovery", "complete", id], "yes", sas, code)).toContain(
			"That device can approve now.",
		);
		expect(await ask(port, phone, "GET", RECOVERY)).toEqual(answered({ recovery: null }));
		expect(await draft(["device", "list"])).toContain(
			`${id}\n  desktop app, confirmed, can approve,`,
		);
		expect(await draft(["recovery", "status"])).toBe("No recovery is under way.\n");
		await phone.close();
	}, VERSION);

	expect(hub.audit().filter((action) => /^(recovery|device)[.]/.test(action))).toEqual([
		"device.claimed",
		"device.bootstrapped",
		"recovery.started",
		"device.revoked",
		"recovery.ready",
		"recovery.window_opened",
		"device.claimed",
		"device.recovered",
		"recovery.completed",
	]);
	const kept = hub.session.store.read((db) => [
		db.all("SELECT * FROM main.audit_events"),
		db.all("SELECT * FROM main.events"),
	]);
	const written = JSON.stringify([logged, kept, elsewhere]);
	expect(secret).toHaveLength(22);
	for (const hidden of [secret, "draftyak-pair:", code]) expect(written).not.toContain(hidden);
});

it("opens the window for the app on this computer while no added address is open", async () => {
	const taken = await heldPort();
	try {
		await changeListeners(hub.session, { kind: "bind", address: "127.0.0.1", port: taken.port });
		await hub.serve(async ({ port }) => {
			await draft(["recovery", "start", hub.owner.id], "yes", code);
			await run(clock, 24 * HOUR);
			expect(await refuses(["recovery", "pair"], "yes")).toContain(
				"No address is open where another device could reach the hub",
			);
			const opened = await draft(["recovery", "pair-here"], "yes");
			expect(shown(opened).addr).toEqual([`127.0.0.1:${port}`]);
			expect(opened).toContain("Only the app on this computer can use it");
		}, VERSION);
	} finally {
		await taken.release();
	}
});

it("shows a code for other devices once an address leads to the hub", async () => {
	const { port, release } = await heldPort();
	await release();
	const name = `hub.home.arpa:${port}`;
	await changeListeners(hub.session, { kind: "bind", address: "127.0.0.1", port });
	await changeListeners(hub.session, { kind: "advertise", addresses: [name] });
	await hub.serve(async () => {
		await draft(["recovery", "start", hub.owner.id], "yes", code);
		await run(clock, 24 * HOUR);
		const opened = await draft(["recovery", "pair"], "yes");
		expect(shown(opened).addr).toEqual([name]);
		expect(opened).not.toContain("Only the app on this computer");
	}, VERSION);
});
