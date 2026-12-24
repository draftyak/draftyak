import { once } from "node:events";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Account } from "@draftyak/protocol/entities/account";
import type { ScheduleAt } from "@draftyak/protocol/snapshot";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createNativeOutboxReadContext,
	type NativeOutboxReadContext,
} from "../../src/api/device/outbox-context.ts";
import {
	isNativeHttpPath,
	nativeHttpResponseBytes,
	readNativeHttpOperation,
} from "../../src/api/native-http.ts";
import { createNativeApiRouter, type NativeApiRouter } from "../../src/api/router.ts";
import type { ScheduledSend, ScheduledSendPage } from "../../src/api/scheduling-outbox.ts";
import type { NativeDevicePeer } from "../../src/authz/native-peer.ts";
import { newId } from "../../src/kernel/ids.ts";
import {
	createNativeRuntimeState,
	type NativeRuntimeState,
} from "../../src/lifecycle/native-runtime-state.ts";
import {
	expireNativeOutboxMissed,
	resetNativeOutboxProposalsForRestoreInTransaction,
} from "../../src/outbox/propose.ts";
import type { HoldView } from "../../src/outbox/scheduler-ports.ts";
import { watchChainReads } from "../audit/segment-fixture.ts";
import { native } from "../outbox/propose-fixture.ts";
import {
	advanceTo,
	claimPort,
	claimRequest,
	giveToAnotherOwner,
	type SchedulingFixture,
	schedulingFixture,
	stored,
} from "./scheduling-fixture.ts";

const NOTICE = "/api/v1/scheduling/notice";
const SENDS = "/api/v1/scheduling/outbox";
const decoder = new TextDecoder();

let f: SchedulingFixture;
let runtime: NativeRuntimeState;
let outbox: NativeOutboxReadContext;
let api: NativeApiRouter;
let holds: readonly HoldView[] = [];

beforeAll(async () => {
	f = await schedulingFixture();
	runtime = createNativeRuntimeState(f.session, "sidecar");
	outbox = createNativeOutboxReadContext(f.session, f.expiry.base.native.key, runtime);
	api = createNativeApiRouter(f.session, { outbox, runtime, holds: () => holds });
}, 120_000);

beforeEach(() => {
	holds = [];
});

afterAll(async () => {
	outbox?.close();
	await runtime?.close();
	await f?.close();
});

const desktop = (): NativeDevicePeer => f.expiry.base.device.peer;
const cancelPath = (id: string): string => `${SENDS}/${id}/cancel`;

function call(peer: NativeDevicePeer, method: string, path: string, router = api) {
	const { status, body } = router.dispatch(peer, method, path, undefined);
	return { status, body: JSON.parse(decoder.decode(body)) as unknown };
}

function page(path = SENDS, router = api): ScheduledSendPage {
	const { status, body } = call(desktop(), "GET", path, router);
	expect(status).toBe(200);
	return body as ScheduledSendPage;
}

const find = (id: string): ScheduledSend | undefined =>
	page().sends.find(({ item }) => item.id === id);

const refusal = (status: number, code: string) => ({ status, body: { code } });

function retire({ id, userId }: Account): void {
	const { accountDatabase, accounts, replaceAccount } = f.expiry.base;
	const { generation } = replaceAccount(id, (value) => ({ ...value, status: "disconnecting" }));
	accountDatabase.write((scope) => accounts.retire(scope, userId, id, generation));
}

function inTenMinutes(): ScheduleAt {
	const notBefore = Math.ceil(f.expiry.base.time.wall / 60_000) * 60_000 + 600_000;
	return {
		kind: "at",
		notBefore,
		zone: "UTC",
		localWallTime: `${new Date(notBefore).toISOString().slice(0, 16)}+00:00`,
		latenessSec: 900,
		holdIfNewInbound: false,
	};
}

describe("the scheduling notice", () => {
	const rows = () =>
		f.expiry.base.native.store.read((db) => db.all("SELECT * FROM main.scheduling_notices"));

	it("is unread until the desktop confirms it, and keeps the first time", async () => {
		expect(call(desktop(), "GET", NOTICE)).toEqual({ status: 200, body: { acknowledgedAt: null } });
		const earliest = Date.now();
		const first = call(desktop(), "PUT", NOTICE);
		const { acknowledgedAt } = first.body as { acknowledgedAt: number };
		expect(first.status).toBe(200);
		expect(acknowledgedAt).toBeGreaterThanOrEqual(earliest);
		expect(acknowledgedAt).toBeLessThanOrEqual(Date.now());
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(call(desktop(), "PUT", NOTICE)).toEqual(first);
		expect(call(desktop(), "GET", NOTICE)).toEqual(first);
		expect(call(f.cli.peer, "GET", NOTICE)).toEqual(first);
		expect(rows()).toEqual([
			{ user_id: native.owner(f.expiry.base.native), acknowledged_at: acknowledgedAt },
		]);
	});

	it("can only be confirmed by a device that may change settings", async () => {
		const before = rows();
		const phone = await f.pairPhone();
		const unknown = await native.device(f.expiry.base.native);
		for (const peer of [f.cli.peer, phone.peer, unknown.peer])
			expect(call(peer, "PUT", NOTICE)).toEqual(refusal(403, "FORBIDDEN"));
		expect(call(unknown.peer, "GET", NOTICE)).toEqual(refusal(403, "FORBIDDEN"));
		expect(rows()).toEqual(before);
	});

	it("approves nothing and changes no send", async () => {
		const waiting = f.expiry.base.proposal({ schedule: inTenMinutes() });
		const before = stored(f.expiry);
		expect(call(desktop(), "PUT", NOTICE).status).toBe(200);
		expect(stored(f.expiry)).toEqual(before);
		expect(f.expiry.read(waiting.id)?.state).toBe("PENDING_APPROVAL");
	});
});

describe("the scheduled sends", () => {
	it("show the frozen window and destination, and never the message", async () => {
		const { id, binding, account, input } = await f.expiry.approve("at");
		const record = f.expiry.read(id);
		const { scheduling, holdsKnown } = page();
		expect(scheduling).toEqual({ mode: "sidecar", scheduler: "unavailable", syncPaused: false });
		expect(holdsKnown).toBe(true);
		const send = find(id);
		expect(send).toEqual({
			item: {
				id,
				accountId: account.id,
				draftId: binding.draftId,
				rev: input.expectedRev,
				proposedBy: { kind: "owner", id: account.userId },
				contentHash: record?.contentHash,
				flagsHash: record?.flagsHash,
				notBefore: record?.notBefore,
				deliverBy: record?.deliverBy,
				requiredApprovals: 1,
				createdAt: record?.createdAt,
				updatedAt: record?.updatedAt,
				state: "SCHEDULED",
				stateReason: null,
			},
			summary: {
				outboxId: id,
				accountId: account.id,
				alias: account.alias,
				destination: "dytest-recipient@example.invalid",
				destinationTruncated: false,
				moreRecipients: 0,
				schedule: input.snapshot.schedule,
				deliverBy: record?.deliverBy,
			},
			inConversation: false,
			accountMode: "full",
			hold: null,
		});
		expect(JSON.stringify(send)).not.toMatch(/DYTEST (subject|draft body|native footer)/);
	});

	it("name the channel of a chat message, which is always part of a conversation", async () => {
		const { id } = await f.expiry.approve("at", "chat");
		expect(find(id)).toMatchObject({
			summary: { destination: "DYTEST room", moreRecipients: 0 },
			inConversation: true,
		});
	});

	it("tell when their account has become read-only", async () => {
		const { id, account } = await f.expiry.approve("at");
		f.expiry.base.replaceAccount(account.id, (value) => ({ ...value, mode: "read_only" }));
		expect(find(id)).toMatchObject({ item: { state: "SCHEDULED" }, accountMode: "read_only" });
	});

	it("leave out a retired account and keep every other one, in the tray too", async () => {
		const kept = await f.expiry.approve("at");
		const { id, account } = await f.expiry.approve("at");
		const waiting = f.expiry.base.proposal({ schedule: inTenMinutes() });
		const tray = () => {
			const { items, scheduledCount, ...pending } = outbox.summary(desktop());
			return {
				ids: [...items.map(({ outboxId }) => outboxId), ...pending.pendingApprovalIds],
				counts: [scheduledCount, pending.pendingApprovalCount],
			};
		};
		const before = tray();
		expect(before.ids).toEqual(expect.arrayContaining([kept.id, id, waiting.id]));
		for (const retired of [account, waiting.account]) retire(retired);
		expect(f.expiry.read(id)?.state).toBe("SCHEDULED");
		expect(find(id)).toBeUndefined();
		expect(find(kept.id)?.item.state).toBe("SCHEDULED");
		expect(tray()).toEqual({
			ids: before.ids.filter((listed) => listed !== id && listed !== waiting.id),
			counts: before.counts.map((count) => count - 1),
		});
	});

	it.each([
		["missing", "DELETE FROM main.accounts WHERE id=?"],
		["damaged", "UPDATE main.accounts SET account_json='{{' WHERE id=?"],
	])("are refused as a whole when the row of an account is %s", async (_state, change) => {
		const { id, account } = await f.expiry.approve("at");
		const { store } = f.expiry.base.native;
		const row = store.read((db) =>
			db.get<Record<string, string | number>>("SELECT * FROM main.accounts WHERE id=?", [
				account.id,
			]),
		);
		store.write((tx) => tx.run(change, [account.id]));
		const listed = call(desktop(), "GET", SENDS);
		store.write((tx) =>
			tx.run("INSERT OR REPLACE INTO main.accounts VALUES(?,?,?,?,?)", Object.values(row ?? {})),
		);
		expect(listed).toEqual(refusal(503, "UNAVAILABLE"));
		expect(find(id)?.item.state).toBe("SCHEDULED");
	});

	it("leave out proposals that wait for approval and sends without a schedule", async () => {
		const waiting = f.expiry.base.proposal({ schedule: inTenMinutes() });
		const now = await f.expiry.approve("now");
		expect(find(waiting.id)).toBeUndefined();
		expect(find(now.id)).toBeUndefined();
	});

	it("keep a missed send until its draft is proposed again", async () => {
		const { base, target } = f.expiry;
		const missed = await f.expiry.approve("at");
		advanceTo(f.expiry, claimRequest(f.expiry, missed.id).window.deliverBy + 1);
		expect(expireNativeOutboxMissed(target, missed.id)).toBe(true);
		expect(find(missed.id)?.item).toMatchObject({
			state: "NEEDS_REAPPROVAL",
			stateReason: "missed",
		});
		const id = newId(base.time.wall);
		target.propose(desktop(), {
			...missed.input,
			snapshot: { ...missed.input.snapshot, outbox: id, schedule: inTenMinutes() },
			expiresAt: base.time.wall + 3_600_000,
		});
		expect(find(missed.id)).toBeUndefined();
		expect(find(id)).toBeUndefined();
	});

	it("show a restored send until its draft is closed", async () => {
		const { base, target } = f.expiry;
		const { id, binding } = await f.expiry.approve("at");
		base.native.store.write((tx) => resetNativeOutboxProposalsForRestoreInTransaction(target, tx));
		expect(find(id)?.item).toMatchObject({ state: "NEEDS_REAPPROVAL", stateReason: "restored" });
		const draftState = (state: string) =>
			base.native.store.write((tx) =>
				tx.run(
					"UPDATE main.native_drafts SET payload=json_set(payload,'$.draft.state',?) WHERE id=?",
					[state, binding.draftId],
				),
			);
		draftState("discarded");
		expect(find(id)).toBeUndefined();
		draftState("open");
		expect(find(id)?.item.stateReason).toBe("restored");
	});

	it("tell which waiting sends are held and since when", async () => {
		const held = await f.expiry.approve("at");
		const paused = await f.expiry.approve("at");
		const sending = await f.expiry.approve("at");
		const request = claimRequest(f.expiry, sending.id);
		advanceTo(f.expiry, request.window.notBefore + 1_000);
		await claimPort(f.expiry).claim(request, new AbortController().signal);
		const own = { outboxId: held.id, accountId: held.account.id };
		holds = [
			{ ...own, outboxId: null, scope: "account", kind: "account", sinceWall: 3 },
			{ ...own, scope: "item", kind: "read", sinceWall: 5 },
			{
				outboxId: null,
				accountId: paused.account.id,
				scope: "account",
				kind: "skew",
				sinceWall: 7,
			},
			{
				outboxId: null,
				accountId: sending.account.id,
				scope: "account",
				kind: "account",
				sinceWall: 9,
			},
		];
		expect(find(held.id)?.hold).toEqual({ kind: "read", since: 5 });
		expect(find(paused.id)?.hold).toEqual({ kind: "skew", since: 7 });
		expect(find(sending.id)).toMatchObject({ item: { state: "SENDING" }, hold: null });
	});

	it("say when the hub can't tell whether they are held", async () => {
		const { id } = await f.expiry.approve("at");
		const broken = () => {
			throw new Error("DYTEST holds unavailable");
		};
		for (const source of [{}, { holds: broken }]) {
			const router = createNativeApiRouter(f.session, { outbox, runtime, ...source });
			const { holdsKnown, sends } = page(SENDS, router);
			expect(holdsKnown).toBe(false);
			expect(sends.find(({ item }) => item.id === id)?.hold).toBeNull();
		}
	});

	it("continue after a cursor and refuse a malformed one", async () => {
		await f.expiry.approve("at");
		await f.expiry.approve("at");
		const ids = page().sends.map(({ item }) => item.id);
		expect(ids).toEqual([...ids].sort());
		const [first, second] = ids;
		const rest = page(`${SENDS}?afterId=${first}`);
		expect(rest.sends.map(({ item }) => item.id)).toEqual(ids.slice(1));
		expect(rest.sends[0]?.item.id).toBe(second);
		expect(rest.nextId).toBeNull();
		for (const cursor of [
			"",
			"x",
			first?.toLowerCase(),
			`${first}&afterId=${first}`,
			`${first}%20`,
		])
			expect(call(desktop(), "GET", `${SENDS}?afterId=${cursor}`)).toEqual(
				refusal(400, "INVALID_REQUEST"),
			);
	});

	it("check the whole audit log no more often than an empty page does", async () => {
		for (let count = 0; count < 3; count += 1) await f.expiry.approve("at");
		const reads = watchChainReads();
		try {
			const { sends } = page();
			const full = reads.splice(0).length;
			expect(sends.length).toBeGreaterThanOrEqual(3);
			expect(page(`${SENDS}?afterId=${sends.at(-1)?.item.id}`).sends).toEqual([]);
			expect(reads.length).toBeGreaterThan(0);
			expect(full).toBe(reads.length);
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("are hidden from a device the hub doesn't know", async () => {
		const unknown = await native.device(f.expiry.base.native);
		expect(call(unknown.peer, "GET", SENDS)).toEqual(refusal(403, "FORBIDDEN"));
	});
});

describe("a cancellation request", () => {
	it.each(["desktop", "CLI"])("returns the draft when it comes from the %s", async (from) => {
		const peer = from === "CLI" ? f.cli.peer : desktop();
		const item = await f.expiry.approve("at");
		expect(call(peer, "POST", cancelPath(item.id))).toEqual({
			status: 200,
			body: { outboxId: item.id, outcome: "cancelled", state: "CANCELLED", stateReason: null },
		});
		expect(f.expiry.read(item.id)?.state).toBe("CANCELLED");
		expect(f.expiry.revisions.current(item.binding).lockId).toBeNull();
		expect(find(item.id)).toBeUndefined();
		const settled = stored(f.expiry);
		expect(call(peer, "POST", cancelPath(item.id))).toEqual({
			status: 200,
			body: { outboxId: item.id, outcome: "unchanged", state: "CANCELLED", stateReason: null },
		});
		expect(stored(f.expiry)).toEqual(settled);
	});

	it("says that sending already started when the claim came first", async () => {
		const item = await f.expiry.approve("at");
		const request = claimRequest(f.expiry, item.id);
		advanceTo(f.expiry, request.window.notBefore + 1_000);
		await claimPort(f.expiry).claim(request, new AbortController().signal);
		const before = stored(f.expiry);
		expect(call(desktop(), "POST", cancelPath(item.id))).toEqual({
			status: 200,
			body: { outboxId: item.id, outcome: "unchanged", state: "SENDING", stateReason: null },
		});
		expect(stored(f.expiry)).toEqual(before);
	});

	it("changes nothing for a phone, an unknown device or an unknown send", async () => {
		const item = await f.expiry.approve("at");
		const phone = await f.pairPhone();
		const unknown = await native.device(f.expiry.base.native);
		const before = stored(f.expiry);
		expect(call(phone.peer, "POST", cancelPath(item.id))).toEqual(refusal(403, "FORBIDDEN"));
		expect(call(unknown.peer, "POST", cancelPath(item.id))).toEqual(refusal(403, "FORBIDDEN"));
		expect(call(desktop(), "POST", cancelPath(newId(Date.now())))).toEqual(
			refusal(404, "NOT_FOUND"),
		);
		expect(stored(f.expiry)).toEqual(before);
	});

	it("never reaches a send of another owner, which no list shows either", async () => {
		const { id } = await f.expiry.approve("at");
		expect(find(id)).toBeDefined();
		const userId = giveToAnotherOwner(f.expiry, id);
		expect(f.expiry.read(id)).toMatchObject({ userId, state: "SCHEDULED" });
		const before = stored(f.expiry);
		expect(find(id)).toBeUndefined();
		for (const peer of [desktop(), f.cli.peer])
			expect(call(peer, "POST", cancelPath(id))).toEqual(refusal(404, "NOT_FOUND"));
		expect(stored(f.expiry)).toEqual(before);
	});

	it("is refused with a body, another method or a malformed path", async () => {
		const { id } = await f.expiry.approve("at");
		const before = stored(f.expiry);
		const requests: [string, string, Uint8Array?][] = [
			["POST", cancelPath(id), new Uint8Array()],
			["POST", cancelPath(id), new TextEncoder().encode("{}")],
			["PUT", NOTICE, new TextEncoder().encode("{}")],
			["GET", cancelPath(id)],
			["PUT", cancelPath(id)],
			["DELETE", cancelPath(id)],
			["POST", SENDS],
			["DELETE", NOTICE],
			["POST", `${cancelPath(id)}?force=1`],
			["POST", `${cancelPath(id)}/`],
			["POST", cancelPath(id.toLowerCase())],
			["POST", cancelPath("8".repeat(26))],
			["POST", `${SENDS}/${id}/approve`],
			["GET", "/api/v1/scheduling/"],
			["GET", `${SENDS}?afterId=${id}${"0".repeat(128)}`],
		];
		for (const [method, path, body] of requests) {
			const response = api.dispatch(desktop(), method, path, body);
			expect([method, path, response.status]).toEqual([method, path, 400]);
		}
		expect(stored(f.expiry)).toEqual(before);
	});

	it("is unavailable on a hub that serves no outbox", async () => {
		const { id } = await f.expiry.approve("at");
		const router = createNativeApiRouter(f.session);
		expect(call(desktop(), "GET", SENDS, router)).toEqual(refusal(503, "UNAVAILABLE"));
		expect(call(desktop(), "POST", cancelPath(id), router)).toEqual(refusal(503, "UNAVAILABLE"));
		expect(call(desktop(), "GET", NOTICE, router).status).toBe(200);
		expect(f.expiry.read(id)?.state).toBe("SCHEDULED");
	});
});

describe("scheduling requests over HTTP", () => {
	let server: Server;
	let port: number;

	beforeAll(async () => {
		server = createServer(async (request, response) => {
			try {
				const operation = await readNativeHttpOperation(request);
				const result = api.dispatch(desktop(), operation.method, operation.path, operation.body);
				response.writeHead(result.status, { "content-type": "application/json" });
				response.end(nativeHttpResponseBytes(operation, result));
			} catch {
				response.writeHead(400, { connection: "close" }).end();
			}
		}).listen(0, "127.0.0.1");
		await once(server, "listening");
		({ port } = server.address() as AddressInfo);
	});

	afterAll(async () => {
		server.close();
		await once(server, "close");
	});

	function status(method: string, path: string, length: string | undefined, sent = "") {
		return new Promise<number | undefined>((resolve, reject) => {
			const headers = length === undefined ? {} : { "content-length": length };
			const outgoing = httpRequest(
				{ host: "127.0.0.1", port, method, path, headers },
				(response) => {
					response.resume();
					response.once("end", () => resolve(response.statusCode));
				},
			);
			outgoing.once("error", reject);
			outgoing.end(sent);
		});
	}

	it("work with fetch, which announces an empty body on PUT and POST", async () => {
		const { id } = await f.expiry.approve("at");
		const origin = `http://127.0.0.1:${port}`;
		const confirmed = await fetch(`${origin}${NOTICE}`, { method: "PUT" });
		expect(confirmed.status).toBe(200);
		const listed = await fetch(`${origin}${SENDS}`);
		const { sends } = (await listed.json()) as ScheduledSendPage;
		expect(sends.map(({ item }) => item.id)).toContain(id);
		const cancelled = await fetch(`${origin}${cancelPath(id)}`, { method: "POST" });
		expect(await cancelled.json()).toMatchObject({ outboxId: id, outcome: "cancelled" });
		expect(f.expiry.read(id)?.state).toBe("CANCELLED");
	});

	it("are refused when they carry a body or a length that the operation doesn't have", async () => {
		const { id } = await f.expiry.approve("at");
		const before = stored(f.expiry);
		for (const [method, path, length, sent] of [
			["POST", cancelPath(id), "2", "{}"],
			["POST", cancelPath(id), "00", ""],
			["PUT", NOTICE, "2", "{}"],
			["GET", NOTICE, "0", ""],
			["GET", SENDS, "0", ""],
			["PUT", cancelPath(id), "0", ""],
			["POST", NOTICE, "0", ""],
			["POST", SENDS, "0", ""],
		] as const)
			expect([method, path, length, await status(method, path, length, sent)]).toEqual([
				method,
				path,
				length,
				400,
			]);
		expect(stored(f.expiry)).toEqual(before);
	});

	it("stay inside the scheduling paths and their response limits", () => {
		for (const path of [NOTICE, SENDS, `${SENDS}?afterId=x`, "/api/v1/scheduling/other"])
			expect(isNativeHttpPath(path)).toBe(true);
		for (const path of ["/api/v1/scheduling", "/api/v1/scheduling-other", "/device/v1/scheduling"])
			expect(isNativeHttpPath(path)).toBe(false);
		const fits = (method: string, path: string, size: number) => {
			const operation = { method, path, body: undefined };
			const body = new Uint8Array(size);
			return () => nativeHttpResponseBytes(operation, { status: 200, body }).byteLength;
		};
		for (const [method, path, limit] of [
			["GET", SENDS, 262_144],
			["GET", `${SENDS}?afterId=x`, 262_144],
			["POST", cancelPath("0".repeat(26)), 4096],
			["GET", NOTICE, 4096],
			["PUT", NOTICE, 4096],
		] as const) {
			expect(fits(method, path, limit)()).toBe(limit);
			expect(fits(method, path, limit + 1)).toThrow("UNAVAILABLE");
		}
	});
});
