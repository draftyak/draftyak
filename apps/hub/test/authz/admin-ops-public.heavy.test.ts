import { randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import * as adminOps from "../../src/authz/admin-ops.ts";
import { newId } from "../../src/kernel/ids.ts";
import { MasterKey } from "../../src/kernel/master-key.ts";
import { type HubSession, openHubSession } from "../../src/lifecycle/session.ts";
import {
	closeSessionTransport,
	nativeBinding,
	sessionFixture,
	sessionTransport,
} from "../lifecycle/session-helpers.ts";
import { bootstrap, closeFixture, fixture, type NativeFixture, PIN } from "./native-fixture.ts";

// The admitted kind whose request still takes any ids, because it has no review subject yet.
const ANY_IDS = "security.key-rotate";

it("builds the admin-op service and runs a CLI op through the package root", async () => {
	const hub = await import("../../src/index.ts");
	expect(hub.createAdminOps).toBe(adminOps.createAdminOps);
	expect(hub.runCliAdminOp).toBe(adminOps.runCliAdminOp);
	const f = await fixture();
	try {
		await bootstrap(f);
		const service = hub.createAdminOps({
			store: f.store,
			audit: f.audit,
			devices: f.registry,
			pins: f.pins,
		});
		const kinds: string[] = [];
		service.registry.registerAdminOp(ANY_IDS, async (op) => {
			kinds.push(op.kind);
			return { notices: [], done: Promise.resolve({ ok: true, ownerAction: false, notices: [] }) };
		});
		expect(await hub.runCliAdminOp(service, { kind: ANY_IDS, ids: [newId()], pin: PIN })).toEqual({
			ok: true,
			ownerAction: false,
			notices: [],
		});
		expect(kinds).toEqual([ANY_IDS]);
		await service.close();
	} finally {
		await closeFixture(f);
	}
});

it("runs a CLI op through the built package root over a built session's own objects", async () => {
	const built: typeof import("../../src/index.ts") = await import(
		new URL("../../dist/index.mjs", import.meta.url).href
	);
	for (const name of ["createAdminOps", "runCliAdminOp"] as const)
		expect(typeof built[name]).toBe("function");
	const temporary = sessionFixture("draftyak-admin-ops-public-");
	const bytes = randomBytes(32),
		keys = [new MasterKey(bytes), new built.MasterKey(bytes)] as const;
	bytes.fill(0);
	const sessions: HubSession[] = [];
	let native: NativeFixture | undefined;
	try {
		// The owner is bootstrapped through a source session; the hub is then reopened built.
		const first = await openHubSession({
			folder: temporary.folder,
			nativeBinding,
			masterKey: keys[0],
		});
		sessions.push(first);
		native = await sessionTransport(first, keys[0], temporary.folder);
		await bootstrap(native);
		await closeSessionTransport(native);
		native = undefined;
		await first.close();
		const reopened = await built.openHubSession({
			folder: temporary.folder,
			nativeBinding,
			masterKey: keys[1],
		});
		sessions.push(reopened);
		const service = built.createAdminOps({
			store: reopened.store,
			audit: reopened.audit,
			devices: reopened.devices,
			pins: reopened.pins,
		});
		const kinds: string[] = [];
		service.registry.registerAdminOp(ANY_IDS, async (op) => {
			kinds.push(op.kind);
			return { notices: [], done: Promise.resolve({ ok: true, ownerAction: false, notices: [] }) };
		});
		expect(await built.runCliAdminOp(service, { kind: ANY_IDS, ids: [newId()], pin: PIN })).toEqual(
			{ ok: true, ownerAction: false, notices: [] },
		);
		expect(kinds).toEqual([ANY_IDS]);
		await service.close();
	} finally {
		const closed = await Promise.allSettled([
			...(native ? [closeSessionTransport(native)] : []),
			...sessions.map((session) => session.close()),
		]);
		for (const key of keys) key.destroy();
		if (closed.every((result) => result.status === "fulfilled")) await temporary.remove();
	}
});
