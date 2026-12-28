import { EventFrame } from "@draftyak/protocol/device-api";
import type { Account } from "@draftyak/protocol/entities/account";
import type { BlobRef } from "@draftyak/protocol/normalized-change";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket, { type ClientOptions } from "ws";
import type { OwnerSettingsHandle } from "../../../src/api/settings.ts";
import { Authorizer } from "../../../src/authz/authorizer.ts";
import type { NativeDevicePeer } from "../../../src/authz/native-peer.ts";
import { EventLog } from "../../../src/events/log.ts";
import type { JobLease } from "../../../src/jobs/queue.ts";
import { newId } from "../../../src/kernel/ids.ts";
import { nativeMailServices } from "../../../src/lifecycle/session.ts";
import {
	createJsonMemberDecoder,
	writeJsonMember,
} from "../../../src/plugins/broker/blob/index.ts";
import type { MetadataAccountRef } from "../../../src/sync/account-ref.ts";
import {
	cleanupEventSocketFixtures,
	createEventSocketFixture,
	type EventSocketFixture,
} from "./events-websocket-fixture.ts";

// The event socket loads settings.ts, which keeps these methods, so both hooks go in first.
const requirePeer = Authorizer.prototype.requirePeerDevice;
const append = EventLog.prototype.append;
let refused: "event" | "last check" | undefined;
let checks = 0;
Authorizer.prototype.requirePeerDevice = function (...input) {
	if (refused === "last check" && ++checks === 2) throw new Error("DYTEST check refused");
	return requirePeer.apply(this, input);
};
EventLog.prototype.append = function (scope, event) {
	if (refused === "event") throw new Error("DYTEST event refused");
	return append.call(this, scope, event);
};
const { createOwnerSettings } = await import("../../../src/api/settings.ts");
const { createNativeEventWebSocket } = await import("../../../src/api/device/events-websocket.ts");

const SETTINGS = {
	zone: "America/Chicago",
	workingHours: { days: ["mon", "tue"], start: "09:00", end: "17:00" },
};
const OTHER = { ...SETTINGS, zone: "Europe/Paris" };
const RAW =
	"From: DYTEST Sender <sender@example.invalid>\r\nTo: dytest-changes@example.invalid\r\nSubject: DYTEST subject\r\n\r\nDYTEST body";

let system: EventSocketFixture;
let settings: OwnerSettingsHandle;
let peer: NativeDevicePeer;
let ownerUserId: string;
const clients: WebSocket[] = [];

/** Opens the event socket of the paired device and returns what arrives, first the ready frame. */
async function connect(): Promise<string[]> {
	const texts: string[] = [];
	const client = new WebSocket(system.url, ["draftyak.events.v1"], system.tls as ClientOptions);
	clients.push(client);
	client.on("message", (data) => texts.push(String(data)));
	client.on("open", () => client.send('{"after":null}'));
	await vi.waitFor(() => expect(texts).toHaveLength(1), 10_000);
	return texts;
}

beforeAll(async () => {
	system = await createEventSocketFixture();
	ownerUserId = system.ownerUserId ?? "";
	settings = createOwnerSettings(system.session);
	const events = createNativeEventWebSocket(system.session);
	system.mount({
		upgrade(connected, ...rest) {
			peer = connected;
			events.upgrade(connected, ...rest);
		},
		close: () => events.close(),
	});
	await connect();
}, 60_000);
afterEach(() => {
	refused = undefined;
	checks = 0;
});
afterAll(async () => {
	for (const client of clients) client.terminate();
	await cleanupEventSocketFixtures();
});

const put = (value: unknown) => settings.put(peer, Buffer.from(JSON.stringify(value)));

describe("saved settings", () => {
	const announced = () => [
		{
			user_id: ownerUserId,
			account_id: null,
			data_class: "hub.state",
			kind: "settings.changed",
			ids: "[]",
		},
	];
	function eventsOf(work: () => unknown): unknown[] {
		const last = system.session.store.read((sql) =>
			sql.get<{ seq: number }>("SELECT last_seq AS seq FROM main.event_meta"),
		);
		if (!last) throw new Error("DYTEST event head missing");
		work();
		return system.session.store.read((sql) =>
			sql.all("SELECT user_id,account_id,data_class,kind,ids FROM main.events WHERE seq>?", [
				last.seq,
			]),
		);
	}

	it("are announced once per change, without a word about their content", () => {
		expect(eventsOf(() => put(SETTINGS))).toEqual(announced());
		expect(eventsOf(() => put(SETTINGS))).toEqual([]);
		const { zone, workingHours } = SETTINGS;
		expect(eventsOf(() => put({ workingHours, zone }))).toEqual([]);
		expect(eventsOf(() => put(OTHER))).toEqual(announced());
		expect(eventsOf(() => put(SETTINGS))).toEqual(announced());
	});

	it("aren't announced when the hub refuses them", () => {
		put(SETTINGS);
		const refusals = [
			() => put({ ...OTHER, zone: "invalid zone" }),
			() => settings.put(peer, Buffer.from("{")),
			() => settings.put({} as NativeDevicePeer, Buffer.from(JSON.stringify(OTHER))),
		];
		for (const refusal of refusals) expect(eventsOf(() => expect(refusal).toThrow())).toEqual([]);
		expect(settings.get(peer)).toEqual(SETTINGS);
	});

	it.each(["event", "last check"] as const)("stay as they were when the %s fails", (step) => {
		put(SETTINGS);
		refused = step;
		expect(eventsOf(() => expect(() => put(OTHER)).toThrow("UNAVAILABLE"))).toEqual([]);
		refused = undefined;
		expect(settings.get(peer)).toEqual(SETTINGS);
	});
});

describe("a paired device", () => {
	it("hears when a mail arrives, when its text is stored and when settings change", async () => {
		const { accounts, database, ingestor, jobs, metadata, openRawWriter } = nativeMailServices(
			system.session,
		);
		const account: Account = {
			channel: "email",
			id: newId(),
			userId: ownerUserId,
			alias: "dytest-changes",
			mode: "full",
			status: "active",
			deletionDeadline: null,
			historyLimitDays: 30,
			disclosureVersion: 1,
			createdAt: Date.now(),
			pluginInstanceId: newId(),
			address: "dytest-changes@example.invalid",
		};
		database.write((scope) => accounts.create(scope, account));
		const ref: MetadataAccountRef = {
			accountId: account.id,
			generation: 1,
			pluginInstanceId: account.pluginInstanceId,
			ownerEpoch: system.session.store.read((sql) => system.session.devices.state(sql).epoch),
			mode: account.mode,
		};
		const lease = (refId: string): JobLease =>
			database.write((scope) => {
				const id = newId();
				jobs.enqueue(scope, {
					id,
					accountId: account.id,
					ownerId: account.userId,
					kind: "sync",
					refId,
				});
				const claimed = jobs.claim(scope, account.id, id);
				if (!claimed) throw new Error("DYTEST job was not claimed");
				return claimed;
			});
		async function fetchRaw(): Promise<BlobRef> {
			const decoder = createJsonMemberDecoder("raw");
			const document = Buffer.from(JSON.stringify({ raw: Buffer.from(RAW).toString("base64url") }));
			async function* entity(): AsyncGenerator<Uint8Array> {
				decoder.countCompressed(document.length);
				yield document;
			}
			const { signal } = new AbortController();
			return writeJsonMember(decoder, entity(), await openRawWriter(ref), signal);
		}
		const page = lease(newId());
		const arrive = () =>
			database.write((scope) =>
				metadata.applyPage(scope, page, {
					...ref,
					expectedCursor: null,
					expectedRevision: 0,
					cursor: "DYTEST-cursor",
					changes: [
						{
							kind: "email.message",
							providerId: "DYTEST-message",
							threadId: "DYTEST-thread",
							internalDate: 1000,
							labelIds: ["INBOX"],
							sizeBytes: RAW.length,
						},
					],
				}),
			);
		const mail = () => {
			const row = system.session.store.read((sql) =>
				sql.get<{ id: string; conversationId: string }>(
					"SELECT id,conversation_id AS conversationId FROM main.content_messages WHERE account_id=?",
					[account.id],
				),
			);
			if (!row) throw new Error("DYTEST mail missing");
			return row;
		};
		const parse = async () => {
			const { id } = mail();
			const raw = await fetchRaw();
			await ingestor.ingest(lease(id), ref, id, raw);
		};

		put(OTHER);
		const texts = await connect();
		/** What `step` tells the device. A changed setting marks its end. */
		async function heard(step: () => unknown): Promise<unknown[]> {
			const start = texts.length;
			await step();
			put(settings.get(peer)?.zone === OTHER.zone ? SETTINGS : OTHER);
			const events = () =>
				texts.slice(start).flatMap((text) => {
					// The contract refuses any other field, so nothing else can be in a frame.
					const frame = EventFrame.parse(JSON.parse(text));
					if (frame.type !== "event") throw new Error(`DYTEST unexpected ${frame.type}`);
					return frame.kind === "jobs.changed" ? [] : [[frame.kind, frame.ids]];
				});
			const end = ["settings.changed", []];
			await vi.waitFor(() => expect(events().at(-1)).toEqual(end), 10_000);
			return events().slice(0, -1);
		}
		const arrived = await heard(arrive);
		expect(arrived).toEqual([
			["messages.changed", [mail().id]],
			["threads.changed", [mail().conversationId]],
		]);
		expect(await heard(parse)).toEqual(arrived);
		expect(await heard(parse)).toEqual([]);
	});
});
