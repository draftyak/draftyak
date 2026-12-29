import { MasterKey } from "../../../src/kernel/master-key.ts";
import { nativeMailServices, openHubSession } from "../../../src/lifecycle/session.ts";
import type { MetadataAccountRef } from "../../../src/sync/account-ref.ts";
import { RAW_CONTENT_CHUNK_BYTES } from "../../../src/sync/raw-store.ts";

// Stores the given number of whole messages for one mailbox and records none of them. Then opens
// the given number of writers, stores bytes with each of them and keeps writing until the parent
// kills this process.
const [folder, nativeBinding, count, account, whole] = process.argv.slice(2);
if (!folder || !nativeBinding || !count || !account || !whole)
	throw new Error("Mail services fixture arguments missing");
const session = await openHubSession({
	folder,
	nativeBinding,
	masterKey: new MasterKey(Buffer.alloc(32, 0x0b)),
});
const mail = nativeMailServices(session);
const ref = JSON.parse(account) as MetadataAccountRef;
const { signal } = new AbortController();
const bytes = new Uint8Array(RAW_CONTENT_CHUNK_BYTES * 3 + 1).fill(7);
for (let index = 0; index < Number(whole); index++) {
	const writer = await mail.openRawWriter(ref);
	await writer.write(bytes, signal);
	await writer.commit(signal);
}
const writers = [];
for (let index = 0; index < Number(count); index++) writers.push(await mail.openRawWriter(ref));
for (const writer of writers) await writer.write(bytes, signal);
process.stdout.write("writing\n");
for (;;) for (const writer of writers) await writer.write(Uint8Array.of(7), signal);
