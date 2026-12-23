import type { HubSession } from "../../src/lifecycle/session.ts";
import type { NativeFixture } from "../authz/native-fixture.ts";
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
): Promise<NativeApiFixture> {
	storages.add(storage);
	const key = storage.key();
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
