import path from "node:path";
import { AuditChain } from "../../../src/audit/chain.ts";
import { EVENT_MIGRATIONS, EventLog } from "../../../src/events/log.ts";
import {
	advanceEpochForRestore,
	DEVICE_MIGRATIONS,
	DeviceRegistry,
} from "../../../src/identity/devices.ts";
import { HubIdentity } from "../../../src/identity/hub-key.ts";
import { PinService } from "../../../src/identity/pin.ts";
import { WorkDatabase } from "../../../src/jobs/database.ts";
import { JOB_MIGRATIONS } from "../../../src/jobs/queue.ts";
import {
	openPluginRegistry,
	PLUGIN_REGISTRY_MIGRATIONS,
	type PluginRegistry,
} from "../../../src/plugins/registry/index.ts";
import { HubStore } from "../../../src/store/store.ts";
import {
	bootstrap,
	closeFixture,
	type NativeFixture,
	fixture as nativeFixture,
} from "../../authz/native-fixture.ts";
import { nativeBinding } from "../../store/helpers.ts";
import {
	type Bundle,
	bundle,
	type Fixture as InstallerFixture,
	fixture as installerFixture,
	removeFixtures,
} from "../installer-fixtures.ts";

export { bundle, installerFixture, removeFixtures };
/** What a restore leaves: the same rows in a new epoch, for an owner who has paired a device again. */
export function restore({ registry, store }: NativeFixture): void {
	store.write((sql) => {
		advanceEpochForRestore(registry, sql);
		sql.run("UPDATE main.device_authority SET bootstrap_done=1 WHERE singleton=1");
	});
}
export async function fixture(
	bootstrapped = true,
	bundles: readonly Bundle[] = [bundle()],
	extraMigrations: Readonly<Record<string, string>> = {},
	/** Opens the hub with these and its own namespaces; one that has a device is bootstrapped. */
	openNative: (
		migrations: Readonly<Record<string, string>>,
	) => Promise<NativeFixture> = nativeFixture,
): Promise<{
	native: NativeFixture;
	files: ReturnType<typeof installerFixture>;
	bundles: readonly Bundle[];
	clock: { failed: boolean };
	database: WorkDatabase;
	events: EventLog;
	open(): Promise<PluginRegistry>;
	/** The hub stops and starts again, perhaps from another app release or with its folder elsewhere. */
	reopen(release?: readonly Bundle[], place?: InstallerFixture): Promise<PluginRegistry>;
	close(): Promise<void>;
}> {
	const migrations = {
		jobs: JOB_MIGRATIONS,
		events: EVENT_MIGRATIONS,
		pluginregistry: PLUGIN_REGISTRY_MIGRATIONS,
		...extraMigrations,
	};
	const native = await openNative(migrations),
		files = installerFixture(),
		opened: PluginRegistry[] = [];
	if (bootstrapped && native.devices.length === 0) await bootstrap(native);
	const clock = { failed: false };
	let database = new WorkDatabase(native.store);
	let events = new EventLog(database, () => {
		if (clock.failed) throw new Error("DYTEST event clock unavailable");
		return 1_800_000_000_000;
	});
	const open = async (release = bundles, place = files): Promise<PluginRegistry> => {
		const registry = await openPluginRegistry({
			store: native.store,
			database,
			devices: native.registry,
			audit: native.audit,
			events,
			installer: place.options(release),
		});
		opened.push(registry);
		return registry;
	};
	return {
		native,
		files,
		bundles,
		clock,
		get database() {
			return database;
		},
		get events() {
			return events;
		},
		open: () => open(),
		async reopen(release, place) {
			for (const registry of opened.splice(0)) await registry.close();
			await native.tls.close();
			native.registry.lock();
			native.pins.lock();
			native.identity.lock();
			native.store.close();
			native.store = new HubStore({
				filename: native.filename,
				nativeBinding,
				masterKey: native.key,
				migrations: {
					audit: path.resolve(import.meta.dirname, "../../../src/store/migrations/audit"),
					core: path.resolve(import.meta.dirname, "../../../src/store/migrations/core"),
					devices: DEVICE_MIGRATIONS,
					...migrations,
				},
			});
			const key = native.key.derive("audit");
			native.audit.destroy();
			native.audit = new AuditChain(key);
			key.fill(0);
			native.identity = await HubIdentity.loadOrCreate(native.store, native.key);
			native.pins = new PinService(native.store, native.audit);
			native.registry = new DeviceRegistry(native.store, native.audit, native.pins, {
				identity: native.identity,
			});
			database = new WorkDatabase(native.store);
			events = new EventLog(database, () => 1_800_000_000_000);
			return open(release, place);
		},
		async close() {
			for (const registry of opened.splice(0)) await registry.close();
			await closeFixture(native);
		},
	};
}
