import type { Account } from "@draftyak/protocol/entities/account";
import { NativeAccounts } from "../../src/accounts/records.ts";
import { EventLog } from "../../src/events/log.ts";
import { WorkDatabase } from "../../src/jobs/database.ts";
import { newId } from "../../src/kernel/ids.ts";
import type { MasterKey } from "../../src/kernel/master-key.ts";
import type { HubSession } from "../../src/lifecycle/session.ts";
import { type NativeFixture, owner } from "../authz/native-fixture.ts";
import {
	closeSessionTransport,
	type SessionFixture,
	sessionFixture,
	sessionTransport,
} from "../lifecycle/session-helpers.ts";

export interface NativeApiFixture {
	readonly storage: SessionFixture;
	readonly session: HubSession;
	readonly native: NativeFixture;
}

const storages = new Set<SessionFixture>();
const transports: NativeFixture[] = [];

/** One open session with its TLS listener. An earlier fixture's storage reopens its data folder. */
export async function openNativeApi(
	storage: SessionFixture = sessionFixture("draftyak-native-api-"),
	key: MasterKey = storage.key(),
): Promise<NativeApiFixture> {
	storages.add(storage);
	const session = await storage.open({ masterKey: key });
	const native = await sessionTransport(session, key, storage.folder);
	transports.push(native);
	return { storage, session, native };
}

export async function closeNativeApis(): Promise<void> {
	for (const native of transports.splice(0)) await closeSessionTransport(native);
	for (const storage of storages) {
		await storage.remove();
		storages.delete(storage);
	}
}

/** Stores email accounts for one user and returns their ids in page order. */
export function seedAccounts(
	f: NativeApiFixture,
	count: number,
	userId: string = owner(f.native),
): string[] {
	const database = new WorkDatabase(f.session.store);
	const accounts = new NativeAccounts(
		database,
		new EventLog(database, Date.now),
		f.session.audit,
		Date.now,
	);
	return database.write((scope) => {
		const ids: string[] = [];
		for (let index = 0; index < count; index++) {
			const account: Account = {
				id: newId(),
				userId,
				alias: `mail-${index}`,
				mode: "full",
				status: "active",
				deletionDeadline: null,
				historyLimitDays: 30,
				disclosureVersion: 1,
				createdAt: Date.now(),
				channel: "email",
				pluginInstanceId: newId(),
				address: `dytest-${index}@example.invalid`,
			};
			accounts.create(scope, account);
			ids.push(account.id);
		}
		return ids.sort();
	});
}
