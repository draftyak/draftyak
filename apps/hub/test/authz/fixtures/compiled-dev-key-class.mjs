import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";

const PIN = "738294";
const [entry, nativeBinding, directory] = process.argv.slice(2);
assert.equal(process.permission.has("net"), false);
assert.equal(process.permission.has("child"), false);
const {
	AuditChain,
	Authorizer,
	AuthzError,
	cliConfirmPinScope,
	DeviceRegistry,
	HubIdentity,
	HubStore,
	MasterKey,
	PinService,
} = await import(pathToFileURL(entry).href);

const dist = path.dirname(entry);
const migrations = {
	audit: path.join(dist, "store/migrations/audit"),
	core: path.join(dist, "store/migrations/core"),
	devices: path.join(dist, "devices-migrations"),
};
const bytes = randomBytes(32);
const masterKey = new MasterKey(bytes);
bytes.fill(0);
const store = new HubStore({
	filename: path.join(directory, "hub.db"),
	nativeBinding,
	masterKey,
	create: true,
	migrations,
});
for (const namespace of Object.keys(migrations)) await store.migrate(namespace);
const auditKey = masterKey.derive("audit");
const audit = new AuditChain(auditKey);
auditKey.fill(0);
const identity = await HubIdentity.loadOrCreate(store, masterKey);
const pins = new PinService(store, audit);
const registry = new DeviceRegistry(store, audit, pins, { identity });
const authorizer = new Authorizer(registry);

/** "granted", or the refusal's fixed code. */
function answer(check) {
	try {
		check();
		return "granted";
	} catch (error) {
		if (error instanceof AuthzError) return error.code;
		throw error;
	}
}
let rows = 0;
/** Row data only: no product path stores a key class. */
function stored(keyClass, window, confirmed) {
	const id = `01JAZ3W3B6Q8M2V0G5T9K4X7${String(rows++).padStart(2, "0")}`;
	const { epoch, ownerUserId } = registry.currentState();
	const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
	store.write((tx) =>
		tx.run(
			"INSERT INTO main.devices(id,user_id,role,name,spki_sha256,approval_key,key_class,claim_window,paired_epoch,paired_at,capabilities,confirmed_epoch,confirmed_via,confirmed_preset,confirmed_at) VALUES(?,?,'device','DYTEST built',?,?,?,?,?,1,?,?,?,?,?)",
			[
				id,
				ownerUserId,
				createHash("sha256").update(id).digest("hex"),
				publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
				keyClass,
				window,
				epoch,
				...(confirmed ? [31, epoch, "recovery", "desktop", 1] : [0, null, null, null, null]),
			],
		),
	);
	return id;
}

const receipt = {};
const sidecars = { dev: stored("dev", "sidecar"), unset: stored(null, "sidecar") };
receipt.bootstrapRoute = store.read((db) => ({
	dev: answer(() => authorizer.requireRoute(db, sidecars.dev, "bootstrap")),
	unset: answer(() => authorizer.requireRoute(db, sidecars.unset, "bootstrap")),
}));
await assert.rejects(registry.bootstrap(sidecars.dev, PIN), { code: "BOOTSTRAP_REFUSED" });
assert.equal(registry.currentState().bootstrapDone, false);
const first = await registry.bootstrap(sidecars.unset, PIN);

const candidate = stored(null, "pairing");
const confirmed = {};
for (const keyClass of [null, "keyring", "dev"]) {
	const name = keyClass ?? "unset";
	const device = stored(keyClass, "pairing", true);
	const pending = stored(keyClass, "pairing");
	const proof = await pins.verify(first.userId, PIN, cliConfirmPinScope(pending));
	confirmed[name] = device;
	receipt[name] = store.read((db) => ({
		capabilities: first.capabilities.map((need) =>
			answer(() => authorizer.requireDevice(db, device, need)),
		),
		sendApproval: answer(() => authorizer.requireKind(db, device, "approval.send.v1")),
		confirmed: authorizer.status(db, device, false).confirmed,
		asApprover: answer(() => authorizer.requireConfirmable(db, device, candidate, "desktop")),
		asCandidate: answer(() =>
			authorizer.requireConfirmable(db, first.deviceId, pending, "desktop"),
		),
	}));
	receipt[name].cliConfirmation = answer(() =>
		store.write((tx) => registry.confirmFromCli(tx, pending, proof)),
	);
}

const revoke = (id) =>
	answer(() => store.write((tx) => assert.equal(registry.revoke(tx, id, { kind: "cli" }), true)));
receipt.revocations = {
	unset: revoke(confirmed.unset),
	keyring: revoke(confirmed.keyring),
	// The dev row still stores the approve capability here.
	lastTrusted: revoke(first.deviceId),
	dev: revoke(confirmed.dev),
};

registry.lock();
pins.lock();
identity.lock();
store.close();
audit.destroy();
masterKey.destroy();
process.stdout.write(JSON.stringify(receipt));
