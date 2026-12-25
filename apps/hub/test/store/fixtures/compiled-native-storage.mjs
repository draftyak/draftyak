import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

let checkpoint = 1;
async function run() {
	// Startup permissions deny network access before loading any product or external module.
	assert.equal(process.permission.has("net"), false);
	assert.equal(process.permission.has("child"), false);
	assert.equal(process.permission.has("fs.read", process.argv[4]), false);
	assert.equal(process.permission.has("fs.read", process.argv[5]), false);
	assert.equal(process.permission.has("fs.read", process.argv[6]), false);
	assert.equal(process.permission.has("fs.read", process.argv[7]), false);
	assert.equal(process.permission.has("fs.read", process.argv[8]), false);
	assert.ok(process.execArgv.includes("--allow-addons"));
	checkpoint = 2;
	const { openNativeStorage, HubStore, MasterKey, AuditChain } = await import("./index.mjs");
	assert.equal(typeof openNativeStorage, "function", "Built root must export openNativeStorage");
	const mode = process.argv[3];
	assert.ok(["healthy", "missing-asset", "invalid-sql", "refused-schema"].includes(mode));
	checkpoint = 3;
	const namespaces = [
		"audit", "core", "devices", "jobs", "events", "revisions", "credentials", "tickets", "accounts", "pluginregistry", "pluginactivation",
		"outbox", "challenges", "verifier", "admin", "adminchallenges", "backup",
		"backupops", "backupchallenges", "ownersettings", "gmailcredentials", "gmailpoll", "gmailconnections", "gmailsends",
	];
	const approvalTables = [
		"outbox", "approval_challenges", "pair_confirm_operations", "approvals", "native_admin_operations", "native_admin_challenges",
		"native_backup_operations", "native_backup_challenges",
	];
	const filename = path.join(import.meta.dirname, "native-storage.db");
	const bytes = randomBytes(32);
	const masterKey = new MasterKey(bytes);
	bytes.fill(0);
	const auditBytes = masterKey.derive("audit");
	const audit = new AuditChain(auditBytes);
	auditBytes.fill(0);
	const options = { filename, masterKey, nativeBinding: process.argv[2] };
	const originalClose = HubStore.prototype.close;
	let store;
	let failedStore;
	let closeCalls = 0;
	let originalCloseReturned = false;
	try {
		if (mode === "refused-schema") {
			// An applied namespace whose delivered asset is missing refuses before any migration.
			store = await openNativeStorage({ ...options, create: true });
			store.close();
			store = undefined;
			const asset = path.join(import.meta.dirname, "events-migrations/0001_events.sql");
			const delivered = readFileSync(asset);
			const originalMigrate = HubStore.prototype.migrate;
			let migrations = 0;
			HubStore.prototype.migrate = function (namespace) {
				migrations++;
				return Reflect.apply(originalMigrate, this, [namespace]);
			};
			try {
				unlinkSync(asset);
				checkpoint = 13;
				await assert.rejects(() => openNativeStorage(options), /^Error: Hub schema files are missing or unreadable$/);
				assert.throws(() => new HubStore(options), /^Error: Database schema is not recognized$/);
				assert.equal(migrations, 0, "A refused schema must not reach migration bookkeeping");
			} finally {
				HubStore.prototype.migrate = originalMigrate;
				writeFileSync(asset, delivered);
			}
			// A namespace the build does not deliver needs its composition's trusted folder.
			const other = path.join(import.meta.dirname, "other.db");
			const callerSql = path.join(import.meta.dirname, "caller-sql");
			mkdirSync(callerSql);
			writeFileSync(path.join(callerSql, "0001_caller.sql"), "CREATE TABLE caller_rows(id INTEGER);");
			checkpoint = 14;
			const custom = new HubStore({ ...options, filename: other, create: true, migrations: { caller: callerSql } });
			try {
				assert.deepEqual(await custom.migrate("caller"), ["0001_caller"]);
			} finally {
				custom.close();
			}
			checkpoint = 15;
			await assert.rejects(
				() => openNativeStorage({ ...options, filename: other }),
				/^Error: Database schema is not recognized$/,
			);
			new HubStore({ ...options, filename: other, migrations: { caller: callerSql } }).close();
			checkpoint = 16;
			store = await openNativeStorage(options);
		} else if (mode !== "healthy") {
			const missing = mode === "missing-asset";
			const asset = path.join(import.meta.dirname, "credentials/migrations/0001_credentials.sql");
			const delivered = readFileSync(asset);
			HubStore.prototype.close = function () {
				failedStore = this;
				closeCalls++;
				const result = Reflect.apply(originalClose, this, []);
				originalCloseReturned = true;
				return result;
			};
			try {
				if (missing) unlinkSync(asset);
				else writeFileSync(asset, "CREATE TABLE broken_bootstrap(;");
				checkpoint = 4;
				await assert.rejects(
					() => openNativeStorage({ ...options, create: true }),
					missing ? /^Error: Hub schema files are missing or unreadable$/ : undefined,
				);
				checkpoint = 5;
				if (missing) {
					assert.equal(closeCalls, 0, "A missing asset must refuse before any store opens");
					assert.equal(existsSync(filename), false, "A missing asset must create no database");
				} else {
					assert.equal(closeCalls, 1, "Failed migration must close its genuine HubStore");
					assert.equal(originalCloseReturned, true, "Original native close must complete");
					assert.ok(failedStore);
					assert.throws(() => failedStore.read(() => undefined), /Database is unavailable/);
				}
			} finally {
				HubStore.prototype.close = originalClose;
				writeFileSync(asset, delivered);
			}
			checkpoint = 6;
			store = await openNativeStorage({ ...options, create: missing });
		} else {
			// Extra runtime fields cannot replace the factory's fixed namespace registration.
			const callerSql = path.join(import.meta.dirname, "caller-sql");
			mkdirSync(callerSql);
			writeFileSync(path.join(callerSql, "0001_caller.sql"), "CREATE TABLE caller_bootstrap_override(id INTEGER);");
			checkpoint = 7;
			store = await openNativeStorage({
				...options,
				create: true,
				migrations: { intruder: callerSql },
			});
			await assert.rejects(() => store.migrate("intruder"), /Migration namespace is not registered/);
			assert.equal(store.read((sql) => sql.get("SELECT 1 FROM sqlite_schema WHERE name='caller_bootstrap_override'")), undefined);
		}
		const inspect = () =>
			store.read((sql) => {
				const rows = sql.all("SELECT rowid,name FROM main.sqlite_schema WHERE type='table'");
				const ordinal = (name) => {
					const row = rows.find((entry) => entry.name === name);
					assert.ok(row, `Missing native schema table ${name}`);
					return row.rowid;
				};
				const coreTables = ["hub_meta", "users", "approval_pins", "native_runtime_settings"];
				for (const name of coreTables) {
					assert.ok(ordinal("audit_events") < ordinal(name), "Audit events must precede core schema");
				}
				for (const name of [
					"device_authority", "devices", "jobs", "jobs_meta", "events", "event_meta", "native_drafts",
					"native_draft_revisions", "native_draft_locks", "credentials", "native_send_attempts", "native_gmail_send_receipts", "native_slack_send_receipts", "accounts",
					"plugin_versions", "plugin_generations", "plugin_registry_identities", "plugin_candidates", "plugin_instances", "native_backup_recovery",
					...approvalTables, "owner_settings", "gmail_credentials", "gmail_poll_journal", "gmail_connection_flows", "gmail_account_clients", "native_gmail_sends",
				]) {
					assert.ok(ordinal("audit_meta") < ordinal(name), "Audit schema must migrate first");
					assert.ok(ordinal("audit_events") < ordinal(name), "Audit events must migrate first");
					for (const coreTable of coreTables) {
						assert.ok(ordinal(coreTable) < ordinal(name), "Core schema must precede component schemas");
					}
				}
				assert.equal(namespaces.length, 24);
				assert.deepEqual(
					rows.map(({ name }) => name).filter((name) => name.startsWith("_migrations_")).sort(),
					namespaces.flatMap((namespace) => [`_migrations_${namespace}`, `_migrations_${namespace}_lock`]).sort(),
				);
				let appliedMigrations = 0;
				for (const namespace of namespaces) {
					if (namespace !== "audit" && namespace !== "core") {
						for (const ledger of [`_migrations_${namespace}`, `_migrations_${namespace}_lock`]) {
							assert.ok(ordinal("audit_meta") < ordinal(ledger), "Audit schema must precede component ledgers");
							assert.ok(ordinal("audit_events") < ordinal(ledger), "Audit events must precede component ledgers");
							for (const table of coreTables) {
								assert.ok(ordinal(table) < ordinal(ledger), "Core schema must precede component ledgers");
							}
						}
					}
					const applied = sql.get(`SELECT count(*) AS n FROM _migrations_${namespace}`).n;
					assert.equal(applied,
						namespace === "credentials" || namespace === "tickets" || namespace === "devices" ? 3
							: namespace === "core" || namespace === "revisions" || namespace === "pluginregistry" || namespace === "ownersettings" ? 2 : 1);
					appliedMigrations += applied;
				}
				assert.equal(appliedMigrations, 34);
				assert.equal(sql.get("SELECT count(*) AS n FROM audit_meta").n, 1);
				assert.equal(sql.get("SELECT count(*) AS n FROM hub_meta").n, 1);
				const core = sql.get("SELECT singleton,identity_wrapped,statement_wrapped,identity_cert FROM hub_meta");
				assert.deepEqual(core, { singleton: 1, identity_wrapped: null, statement_wrapped: null, identity_cert: null });
				assert.equal(sql.get("SELECT count(*) AS n FROM users").n, 0);
				assert.equal(sql.get("SELECT count(*) AS n FROM approval_pins").n, 0);
				assert.deepEqual(sql.get("SELECT singleton,epoch,bootstrap_done,owner_user_id FROM device_authority"),
					{ singleton: 1, epoch: 0, bootstrap_done: 0, owner_user_id: null });
				assert.equal(sql.get("SELECT count(*) AS n FROM devices").n, 0);
				assert.equal(sql.get("SELECT count(*) AS n FROM native_gmail_send_receipts").n, 0);
				assert.equal(sql.get("SELECT count(*) AS n FROM native_slack_send_receipts").n, 0);
				assert.equal(sql.get("SELECT count(*) AS n FROM plugin_versions").n, 0);
				assert.equal(sql.get("SELECT count(*) AS n FROM plugin_generations").n, 0);
				assert.equal(sql.get("SELECT count(*) AS n FROM plugin_registry_identities").n, 0);
				assert.equal(sql.get("SELECT count(*) AS n FROM plugin_candidates").n, 0);
				assert.equal(sql.get("SELECT count(*) AS n FROM plugin_instances").n, 0);
				assert.equal(sql.get("SELECT count(*) AS n FROM native_backup_recovery").n, 0);
				for (const table of approvalTables) {
					assert.equal(sql.get(`SELECT count(*) AS n FROM ${table}`).n, 0);
				}
				const genesis = sql.get("SELECT audit_seq,audit_head,audit_tag FROM audit_meta");
				assert.match(genesis.audit_tag, /^[0-9a-f]{64}$/);
				audit.verify(sql);
				return { rows, genesis, core };
			});
		checkpoint = 8;
		const initial = inspect();
		checkpoint = 9;
		assert.deepEqual({ seq: initial.genesis.audit_seq, head: initial.genesis.audit_head }, { seq: 0, head: "" });
		checkpoint = 10;
		store.write((sql) => audit.append(sql, {
			id: "00000000000000000000000001",
			at: 1_000_000,
			action: "hub.init",
			actor: { kind: "hub", id: null },
			refs: {},
		}));
		const populated = inspect();
		assert.equal(populated.genesis.audit_seq, 1);
		checkpoint = 11;
		store.checkpoint();
		store.close();
		store = undefined;
		assert.notEqual(readFileSync(filename).subarray(0, 16).toString(), "SQLite format 3\0");
		checkpoint = 12;
		store = new HubStore(options);
		assert.deepEqual(inspect(), populated, "Bare reopen must recognize every delivered schema without registration");
		store.close();
		store = undefined;
		store = await openNativeStorage(options);
		assert.deepEqual(inspect(), populated, "Reopen must retain schema and authenticated audit head");
		return {
			ok: true,
			mode,
			networkAllowed: false,
			nativeAddonPermission: true,
			schemas: namespaces.length,
		};
	} finally {
		try {
			HubStore.prototype.close = originalClose;
			store?.close();
			if (failedStore) Reflect.apply(originalClose, failedStore, []);
			audit.destroy();
			masterKey.destroy();
		} catch {
			checkpoint = 90;
			throw new Error("Native fixture cleanup failed");
		}
	}
}

try {
	const result = await run();
	process.stdout.write(`${JSON.stringify(result)}\n`);
} catch {
	process.stdout.write(`${JSON.stringify({ ok: false, checkpoint })}\n`);
	process.exitCode = 1;
}
