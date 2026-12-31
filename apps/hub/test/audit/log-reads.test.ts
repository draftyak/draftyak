import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NativeFixture, TestDevice } from "../authz/native-fixture.ts";
import type { Mailbox } from "../drafts/mailbox-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";

requireLoopbackNetworkGuard();
const [
	{ draftBinding },
	{ newId },
	{ CONTENT_NAMESPACES, HUB_NAMESPACES },
	{ NativeProviderConsent, PROVIDER_CONSENT_MIGRATIONS, providerConsentPinScope },
	{ bootstrap, closeFixture, fixture, owner, PIN },
	{ bindingOf, emailContent, mailbox },
	{ watchLog },
] = await Promise.all([
	import("../../src/api/device/draft-context.ts"),
	import("../../src/kernel/ids.ts"),
	import("../../src/kernel/namespaces.ts"),
	import("../../src/policy/consent.ts"),
	import("../authz/native-fixture.ts"),
	import("../drafts/mailbox-fixture.ts"),
	import("./segment-fixture.ts"),
]);

let f: NativeFixture;
let client: TestDevice;
let box: Mailbox;
beforeEach(async () => {
	f = await fixture({
		...Object.fromEntries(
			Object.entries({ ...HUB_NAMESPACES, ...CONTENT_NAMESPACES }).filter(
				([name]) => !["audit", "core", "devices"].includes(name),
			),
		),
		providerconsents: PROVIDER_CONSENT_MIGRATIONS,
	});
	client = await bootstrap(f);
	const { store, audit, registry, key } = f;
	box = mailbox({ store, audit, devices: registry, key, ownerUserId: owner(f) });
});
afterEach(async () => {
	vi.restoreAllMocks();
	box.destroy();
	await closeFixture(f);
});
/** What goes through the log from here on, once all of its rows are checked. */
function watched(): ReturnType<typeof watchLog> {
	f.store.write((tx) => {
		for (let row = 0; row < 300; row++)
			f.audit.append(tx, {
				id: newId(),
				at: 1,
				action: "hub.seed",
				actor: { kind: "hub", id: null },
				refs: { device: newId() },
			});
	});
	f.store.read((db) => f.audit.verify(db));
	return watchLog();
}

describe("the hub's questions to the audit log about one id", () => {
	it("don't go through all of it for the start of a reply's draft", async () => {
		const record = await box.receive(),
			bound = bindingOf(box.answer(record)),
			seen = watched();
		expect(f.store.write((tx) => box.replies.answeredIdInTransaction(tx, bound))).toBe(
			record.messageId,
		);
		expect(seen.scans).toEqual([]);
	});
	it("don't go through all of it for a draft that isn't there", () => {
		const { draft } = box.create(emailContent()),
			find = (id: string) => f.store.write((tx) => draftBinding(tx, id, box.revisions));
		expect(find(draft.id)).toMatchObject({ draftId: draft.id });
		f.store.write((tx) => {
			tx.run("DELETE FROM main.native_draft_revisions WHERE draft_id=?", [draft.id]);
			tx.run("DELETE FROM main.native_drafts WHERE id=?", [draft.id]);
		});
		const seen = watched();
		expect(find(newId())).toBeUndefined();
		expect(() => find(draft.id)).toThrow(expect.objectContaining({ code: "UNAVAILABLE" }));
		expect(seen.scans).toEqual([]);
	});
	it("don't go through all of it for the owner's consent to a provider", async () => {
		const target = {
				accountId: box.account.id,
				instanceId: newId(),
				profileId: "chat-completions-v1",
				provider: "gmail" as const,
				providerName: "DYTEST Compatible",
				// A literal address needs no DNS.
				endpoint: "https://8.8.8.8/v1/chat/completions",
				destination: "cloud" as const,
				training: "no-train" as const,
			},
			acknowledged = { providerNamed: true, trainingOffAcknowledged: true },
			network = { deniedAddresses: [], deniedPorts: [], allowLocal: true },
			consent = new NativeProviderConsent(
				f.store,
				box.database,
				f.authorizer,
				box.accounts,
				f.audit,
				f.pins,
				f.key,
			),
			authorize = () =>
				consent.authorize(client.peer, target, network, new AbortController().signal);
		try {
			const scope = providerConsentPinScope("set", target, acknowledged);
			consent.set(client.peer, target, acknowledged, await f.pins.verify(owner(f), PIN, scope));
			const seen = watched();
			await expect(authorize()).resolves.toMatchObject({ resolution: { destination: "cloud" } });
			expect(seen.scans).toEqual([]);
			consent.revoke(client.peer, target);
			await expect(authorize()).rejects.toMatchObject({ code: "PROVIDER_POLICY_REFUSED" });
			expect(seen.scans).toEqual([]);
		} finally {
			consent.destroy();
		}
	});
});
