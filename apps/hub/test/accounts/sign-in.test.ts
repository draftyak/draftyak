import { randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Account } from "@draftyak/protocol/entities/account";
import { afterEach, beforeEach, expect, it } from "vitest";
import { signInNeeded } from "../../src/accounts/sign-in.ts";
import { AuditChain } from "../../src/audit/chain.ts";
import {
	type CredentialBinding,
	type CredentialValue,
	CredentialVault,
	revokeCredentialsForRestoreInTransaction,
} from "../../src/credentials/vault.ts";
import { advanceEpoch } from "../../src/identity/devices-rows.ts";
import { newId } from "../../src/kernel/ids.ts";
import { MasterKey } from "../../src/kernel/master-key.ts";
import { HUB_NAMESPACES, migrateHubSchemas } from "../../src/kernel/namespaces.ts";
import { HubStore } from "../../src/store/store.ts";
import { appValue, gmail, slack, slackApp, slackValue, token } from "../credentials/helpers.ts";
import { nativeBinding } from "../store/helpers.ts";

let dir: string;
let key: MasterKey;
let audit: AuditChain;
let store: HubStore;
let vault: CredentialVault;

function open(create: boolean): void {
	const filename = path.join(dir, "hub.db");
	const migrations = HUB_NAMESPACES;
	store = new HubStore({ filename, nativeBinding, masterKey: key, migrations, create });
}
beforeEach(async () => {
	dir = realpathSync(mkdtempSync(path.join(realpathSync(os.tmpdir()), "draftyak-sign-in-test-")));
	key = new MasterKey(randomBytes(32));
	open(true);
	await migrateHubSchemas(store);
	audit = new AuditChain(key.derive("audit"));
	vault = new CredentialVault(store, audit, key);
});
afterEach(() => {
	vault.destroy();
	store.close();
	audit.destroy();
	key.destroy();
	rmSync(dir, { recursive: true, force: true });
});

/** What the restore of a backup does to the sign-ins, in its order. */
const restore = (): void =>
	store.write((tx) => {
		advanceEpoch(store, tx);
		revokeCredentialsForRestoreInTransaction(vault, tx);
	});
const signIn = (owner: CredentialBinding, value: CredentialValue): string =>
	store.write((tx) => vault.createInTransaction(tx, owner, value));
const needed = (id: string, status: Account["status"] = "active") =>
	store.read((db) => signInNeeded(db, { id, status }));

it.each([
	["a mailbox", gmail, () => token()],
	["a workspace", slack, () => slackValue()],
])("says that a restore signed %s out, until it is signed in again", (_, bind, value) => {
	const owner = bind(newId());
	const reference = signIn(owner, value());
	expect(needed(owner.ownerId)).toBeNull();

	restore();
	expect(needed(owner.ownerId)).toBe("restored");
	expect(needed(owner.ownerId, "paused")).toBe("restored");

	vault.destroy();
	store.close();
	open(false);
	vault = new CredentialVault(store, audit, key);
	expect(needed(owner.ownerId)).toBe("restored");

	store.write((tx) => vault.replaceInTransaction(tx, reference, owner, value()));
	expect(needed(owner.ownerId)).toBeNull();
	restore();
	expect(needed(owner.ownerId)).toBe("restored");
	signIn(owner, value());
	expect(needed(owner.ownerId)).toBeNull();
});

it("leaves an account that says itself what is left to do to its status", () => {
	const owner = gmail();
	signIn(owner, token());
	restore();
	expect(needed(owner.ownerId, "credential_lost")).toBeNull();
	expect(needed(owner.ownerId, "disconnecting")).toBeNull();
});

it("asks for no new sign-in where a restore ended none", () => {
	const never = newId();
	const revoked = gmail();
	const removed = slack();
	const app = slackApp();
	const end = (owner: CredentialBinding, reason: "revoke" | "disconnect"): void => {
		const reference = signIn(owner, owner.kind === "gmail-oauth" ? token() : slackValue());
		store.write((tx) => vault.invalidateInTransaction(tx, reference, owner, reason));
	};
	end(revoked, "revoke");
	expect(needed(revoked.ownerId)).toBeNull();

	end(removed, "disconnect");
	signIn(app, appValue());
	restore();
	for (const id of [never, removed.ownerId, app.ownerId]) expect(needed(id)).toBeNull();
});
