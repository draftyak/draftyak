import type { NativeMailIngestor } from "../../content/ingest.ts";
import { GmailOlderMail } from "../../sync/gmail-older.ts";
import { GmailRescanCheck } from "../../sync/gmail-rescan.ts";
import type { NativeParsedStore } from "../../sync/parsed.ts";
import type { NativeRawStore } from "../../sync/raw-store.ts";
import { GmailBodies, GmailBodyEviction } from "./body.ts";
import { GmailPolling, GmailSyncWorkers, type GmailSyncWorkersOptions } from "./job.ts";
import { GmailPrefetch } from "./prefetch.ts";
import { GmailBodyReread } from "./reread.ts";
import { type GmailSyncServicesOptions, gmailSyncServices } from "./sync-binding.ts";

export interface GmailSyncServiceOptions
	extends GmailSyncServicesOptions,
		Pick<GmailSyncWorkersOptions, "gate" | "onError" | "paused" | "served"> {
	readonly raw: NativeRawStore;
	readonly parsed: NativeParsedStore;
	readonly ingestor: NativeMailIngestor;
	/** Days a body is kept after it was last opened. */
	readonly keepDays?: number;
}

export interface GmailSyncService {
	readonly bodies: GmailBodies;
	readonly polling: GmailPolling;
	readonly workers: GmailSyncWorkers;
}

/** All that keeps the connected Gmail mailboxes current, the most urgent work first. */
export function createGmailSyncService(options: GmailSyncServiceOptions): GmailSyncService {
	const { devices, gate, ingestor, keepDays, onError, parsed, paused, raw, served } = options;
	const services = gmailSyncServices(options);
	const wake = (accountId: string): void => workers.wake(accountId);
	const bodies = new GmailBodies({ services, raw, parsed, ingestor, keepDays, wake });
	const polling = new GmailPolling(services);
	const workers = new GmailSyncWorkers({
		services,
		devices,
		served,
		gate,
		paused,
		onError,
		tasks: [
			bodies,
			new GmailBodyReread(services, bodies),
			polling,
			new GmailRescanCheck(services),
			new GmailPrefetch({ services, bodies }),
			new GmailOlderMail(services, bodies),
			new GmailBodyEviction(services, bodies),
		],
	});
	return Object.freeze({ bodies, polling, workers });
}
