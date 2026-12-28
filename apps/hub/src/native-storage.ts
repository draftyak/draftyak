import {
	captureCompositionEntry,
	entryMigrations,
	type HubCompositionEntry,
} from "./kernel/composition.ts";
import { migrateHubStore, openHubStore } from "./kernel/namespaces.ts";
import type { HubStore, StoreOptions } from "./store/store.ts";

export interface NativeStorageOptions extends Omit<StoreOptions, "migrations" | "snapshots"> {
	/** Needed to reopen a file that holds a composed module's tables; composes nothing. */
	readonly compositionEntry?: HubCompositionEntry;
}

/** Opens the current native component schemas; it does not activate an account or controller. */
export async function openNativeStorage(options: NativeStorageOptions): Promise<HubStore> {
	const { compositionEntry } = options;
	const entry =
		compositionEntry === undefined ? undefined : captureCompositionEntry(compositionEntry);
	const store = openHubStore(
		{
			filename: options.filename,
			nativeBinding: options.nativeBinding,
			masterKey: options.masterKey,
			create: options.create === true,
		},
		entryMigrations(entry),
	);
	try {
		await migrateHubStore(store);
		return store;
	} catch (error) {
		store.close();
		throw error;
	}
}
