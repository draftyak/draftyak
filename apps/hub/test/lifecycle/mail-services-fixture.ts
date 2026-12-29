import type { Account } from "@draftyak/protocol/entities/account";
import type { TimerClock } from "../../src/kernel/clock.ts";
import type { HubSession, HubSessionOptions } from "../../src/lifecycle/session.ts";
import type { MetadataAccountRef } from "../../src/sync/account-ref.ts";
import type { NativeMailServices } from "../../src/sync/native-mail-services.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";

requireLoopbackNetworkGuard();
const [
	{ systemClock },
	{ newId },
	{ MasterKey },
	{ nativeMailServices },
	{ bootstrap, owner },
	{ closeSessionTransport, sessionFixture, sessionTransport },
] = await Promise.all([
	import("../../src/kernel/clock.ts"),
	import("../../src/kernel/ids.ts"),
	import("../../src/kernel/master-key.ts"),
	import("../../src/lifecycle/session.ts"),
	import("../authz/native-fixture.ts"),
	import("./session-helpers.ts"),
]);

/** Also the key of the child process, which opens the same folder by itself. */
export const MAIL_KEY = 0x0b;

export interface MailHub {
	readonly folder: string;
	readonly time: { wall: number; monotonic: number };
	readonly ownerId: string;
	session: HubSession;
	/** One active mailbox of the owner, created through the session's own services. */
	mailbox(alias?: string): MetadataAccountRef;
	/** The same for a chat workspace. */
	workspace(): MetadataAccountRef;
	open(options?: Partial<HubSessionOptions>): Promise<HubSession>;
	/** Closes the session and opens the same folder again. */
	reopen(): Promise<NativeMailServices>;
	remove(): Promise<void>;
}

/** A real hub folder whose owner was admitted over a real device connection. */
export async function mailHub(): Promise<MailHub> {
	const storage = sessionFixture("draftyak-mail-services-");
	const time = { wall: Date.now(), monotonic: 1_000 };
	const clock: TimerClock = {
		wallMs: () => time.wall,
		monotonicMs: () => time.monotonic,
		after: systemClock.after,
	};
	const open = (options: Partial<HubSessionOptions> = {}): Promise<HubSession> =>
		storage.open({ clock, masterKey: new MasterKey(Buffer.alloc(32, MAIL_KEY)), ...options });
	try {
		const key = new MasterKey(Buffer.alloc(32, MAIL_KEY));
		const session = await open({ masterKey: key });
		const native = await sessionTransport(session, key, storage.folder);
		try {
			await bootstrap(native);
		} finally {
			await closeSessionTransport(native);
		}
		const common = () => ({
			id: newId(),
			userId: hub.ownerId,
			mode: "full" as const,
			status: "active" as const,
			deletionDeadline: null,
			historyLimitDays: 30,
			disclosureVersion: 1 as const,
			createdAt: time.wall,
			pluginInstanceId: newId(),
		});
		const create = (account: Account): MetadataAccountRef => {
			const { database, accounts } = nativeMailServices(hub.session);
			database.write((scope) => accounts.create(scope, account));
			return {
				accountId: account.id,
				generation: 1,
				pluginInstanceId: account.pluginInstanceId,
				ownerEpoch: hub.session.store.read((sql) => hub.session.devices.state(sql).epoch),
				mode: account.mode,
			};
		};
		const hub: MailHub = {
			folder: storage.folder,
			time,
			ownerId: owner(native),
			session,
			mailbox: (alias = "dytest-mail-services") =>
				create({ ...common(), channel: "email", alias, address: `${alias}@example.invalid` }),
			workspace: () =>
				create({
					...common(),
					channel: "chat",
					alias: "dytest-chat",
					teamId: "T_DYTEST",
					selfUserId: "U_DYTEST",
				}),
			open,
			async reopen() {
				await hub.session.close();
				hub.session = await open();
				return nativeMailServices(hub.session);
			},
			remove: () => storage.remove(),
		};
		return hub;
	} catch (error) {
		await storage.remove();
		throw error;
	}
}

/** Rows of unfinished objects, of stored chunks and of committed objects. */
export function rawRows(session: HubSession): readonly [number, number, number] {
	return session.store.read((sql) => {
		const count = (from: string): number =>
			sql.get<{ n: number }>(`SELECT count(*) AS n FROM main.${from}`)?.n ?? -1;
		return [
			count("rawcontent_objects WHERE state<>'committed'"),
			count("rawcontent_chunks"),
			count("rawcontent_objects WHERE state='committed'"),
		];
	});
}

/** What a killed process leaves: a staged object whose writer no longer exists. */
export function leftover(
	hub: MailHub,
	ref: MetadataAccountRef,
	createdAt: number,
	chunks: number,
): void {
	const id = newId();
	hub.session.store.write((sql) => {
		sql.run(
			`INSERT INTO main.rawcontent_objects
 (id,user_id,account_id,generation,plugin_instance_id,mode,owner_epoch,state,created_at,expires_at,max_bytes,byte_count,chunk_count,sha256)
 VALUES (?,?,?,?,?,?,?,'staged',?,?,?,?,?,'')`,
			[
				id,
				hub.ownerId,
				ref.accountId,
				ref.generation,
				ref.pluginInstanceId,
				ref.mode,
				ref.ownerEpoch,
				createdAt,
				createdAt + 60_000,
				chunks,
				chunks,
				chunks,
			],
		);
		for (let seq = 0; seq < chunks; seq++)
			sql.run("INSERT INTO main.rawcontent_chunks(object_id,seq,bytes,sha256) VALUES(?,?,?,?)", [
				id,
				seq,
				Buffer.of(7),
				"0".repeat(64),
			]);
	});
}
