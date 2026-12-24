import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginErrorResult } from "@draftyak/protocol/errors";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { completeGmailPolling } from "../../src/channels/gmail/completion.ts";
import {
	compareAndSwapGmailPollJournal,
	createGmailPollJournal,
	type GmailPollJournalKey,
	readGmailPollJournal,
} from "../../src/channels/gmail/poll-journal.ts";
import {
	advanceGmailPolling,
	createGmailPollingState,
	type GmailPollingTransition,
} from "../../src/channels/gmail/polling.ts";
import { newId } from "../../src/kernel/ids.ts";
import { MasterKey } from "../../src/kernel/master-key.ts";
import { HUB_NAMESPACES, migrateHubSchemas } from "../../src/kernel/namespaces.ts";
import { HubStore } from "../../src/store/store.ts";
import { nativeBinding } from "../store/helpers.ts";

const key: GmailPollJournalKey = Object.freeze({
	accountId: newId(),
	generation: 1,
	pluginInstanceId: newId(),
	ownerEpoch: 2,
	mode: "full",
});

async function fixture() {
	const dir = mkdtempSync(path.join(realpathSync(os.tmpdir()), "draftyak-poll-journal-"));
	const filename = path.join(dir, "draftyak.db");
	const masterKey = new MasterKey(randomBytes(32));
	const stores: HubStore[] = [];
	const open = (file = filename, create = false) => {
		const store = new HubStore({
			filename: file,
			nativeBinding,
			masterKey,
			migrations: HUB_NAMESPACES,
			create,
		});
		stores.push(store);
		return store;
	};
	const store = open(filename, true);
	await migrateHubSchemas(store);
	return {
		store,
		open,
		/** What a hub that stopped at this moment leaves on disk. */
		stopped: (name: string) => {
			const copy = path.join(dir, name);
			copyFileSync(filename, copy);
			copyFileSync(`${filename}-wal`, `${copy}-wal`);
			return copy;
		},
		cleanup: () => {
			for (const opened of stores) opened.close();
			masterKey.destroy();
			rmSync(dir, { recursive: true, force: true });
			if (existsSync(dir)) throw new Error("Fixture cleanup incomplete");
		},
	};
}

function record(store: HubStore, transition: GmailPollingTransition, beforeCommit?: () => void) {
	if (transition.kind !== "update") throw new Error("Expected a polling update");
	return store.write((tx) => {
		const result = compareAndSwapGmailPollJournal(
			tx,
			key,
			transition.expectedRevision,
			transition.nextSnapshot,
		);
		beforeCommit?.();
		return result;
	});
}

function stored(store: HubStore) {
	const row = store.read((sql) => readGmailPollJournal(sql, key));
	if (row === undefined) throw new Error("Expected a journal row");
	return row;
}

let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
	f = await fixture();
});
afterEach(() => f.cleanup());

describe("Gmail poll journal across a hub restart", () => {
	it("keeps an unfinished poll active and continues it instead of starting another", () => {
		const initial = createGmailPollingState(0);
		expect(f.store.write((tx) => createGmailPollJournal(tx, key, initial))).toEqual({
			kind: "written",
			revision: 0,
		});
		const started = advanceGmailPolling(initial, { kind: "tick", nowMs: 30_000 });
		expect(record(f.store, started)).toEqual({ kind: "written", revision: 1 });
		f.store.close();

		const reopened = f.open();
		const { revision, snapshot } = stored(reopened);
		expect(revision).toBe(1);
		expect(snapshot).toEqual({
			version: 1,
			revision: 1,
			attempt: 1,
			phase: "running",
			active: { runRevision: 1, attempt: 1, startedAtMs: 30_000 },
		});
		expect(advanceGmailPolling(snapshot, { kind: "tick", nowMs: 90_000 })).toMatchObject({
			kind: "unchanged",
			reason: "active",
		});
		expect(
			reopened.write((tx) => createGmailPollJournal(tx, key, createGmailPollingState(90_000))),
		).toEqual({ kind: "conflict" });

		const error: PluginErrorResult = { code: "TRANSIENT", detail: "dytest private detail" };
		const finished = completeGmailPolling(snapshot, {
			runRevision: 1,
			attempt: 1,
			nowMs: 90_000,
			outcome: { kind: "error", error },
		});
		expect(record(reopened, finished)).toEqual({ kind: "written", revision: 2 });
		expect(reopened.read((sql) => sql.all("SELECT * FROM main.gmail_poll_journal"))).toEqual([
			{
				account_id: key.accountId,
				generation: 1,
				plugin_instance_id: key.pluginInstanceId,
				owner_epoch: 2,
				mode: "full",
				format_version: 1,
				revision: 2,
				payload: '{"version":1,"revision":2,"attempt":1,"phase":"waiting","nextDueMs":120000}',
			},
		]);
	});

	it("leaves the previous state when the hub stops before the write commits", () => {
		const initial = createGmailPollingState(0);
		f.store.write((tx) => createGmailPollJournal(tx, key, initial));
		const started = advanceGmailPolling(initial, { kind: "tick", nowMs: 30_000 });
		let uncommitted = "";
		record(f.store, started, () => {
			uncommitted = f.stopped("uncommitted.db");
		});
		const committed = f.stopped("committed.db");

		expect(stored(f.open(uncommitted))).toMatchObject({ revision: 0, snapshot: initial });
		expect(stored(f.open(committed))).toMatchObject({
			revision: 1,
			snapshot: { phase: "running", active: { runRevision: 1 } },
		});
	});
});
