import { createHash } from "node:crypto";
import type { CurrentDraft } from "@draftyak/protocol/draft-read";
import type { DraftContent } from "@draftyak/protocol/entities/draft";
import { canonicalize } from "@draftyak/protocol/jcs";
import { fromBase64Url } from "@draftyak/protocol/scalars";
import { signStatement } from "@draftyak/protocol/sign";
import { parseStatement, requiredAckCodes } from "@draftyak/protocol/statements";
import type { NativeApiRouter } from "../../src/api/router.ts";
import type { DraftBinding, NativeRevision } from "../../src/drafts/revisions.ts";
import type { MasterKey } from "../../src/kernel/master-key.ts";
import type {
	NativeProposalFacts,
	NativeProposalRecord,
	NativeOutboxProposals as Proposals,
} from "../../src/outbox/propose.ts";
import type { TestDevice } from "../authz/native-fixture.ts";
import type { Mailbox } from "../drafts/mailbox-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { NativeApiFixture } from "./native-api-fixture.ts";

requireLoopbackNetworkGuard();
const [
	{ createNativeApiRouter },
	{ computeDraftFlags },
	{ ChallengeService },
	{ systemClock },
	{ newId },
	{ NativeOutboxProposals, destroyNativeOutboxProposals },
	{ SendApprovalVerifier },
	{ admit, bootstrap, device, owner, PIN },
	{ mailbox },
	{ signFixtureDraftRow },
	{ sessionFixture },
	{ approvedPlugins },
	{ openNativeApi },
] = await Promise.all([
	import("../../src/api/router.ts"),
	import("../../src/drafts/draft-flags.ts"),
	import("../../src/identity/challenges.ts"),
	import("../../src/kernel/clock.ts"),
	import("../../src/kernel/ids.ts"),
	import("../../src/outbox/propose.ts"),
	import("../../src/outbox/verifier.ts"),
	import("../authz/native-fixture.ts"),
	import("../drafts/mailbox-fixture.ts"),
	import("../drafts/revision-corruption.ts"),
	import("../lifecycle/session-helpers.ts"),
	import("../plugins/activation/approved-plugins.ts"),
	import("./native-api-fixture.ts"),
]);

export interface Answer {
	readonly status: number;
	readonly text: string;
	readonly value: unknown;
}
export interface DraftApi {
	readonly f: NativeApiFixture;
	readonly key: MasterKey;
	/** The owner's own device, with every right. */
	readonly client: TestDevice;
	/** Paired, but never confirmed by the owner. */
	readonly unconfirmed: TestDevice;
	readonly user: string;
	readonly box: Mailbox;
	readonly router: NativeApiRouter;
	readonly outbox: Proposals;
	get(path: string, peer?: TestDevice["peer"]): Answer;
	post(path: string, body: Uint8Array | undefined, peer?: TestDevice["peer"]): Answer;
	save(draftId: string, expectedRev: number, content: unknown, peer?: TestDevice["peer"]): Answer;
	propose(current: CurrentDraft): NativeProposalRecord;
	approve(outboxId: string): Promise<NativeProposalRecord>;
	stored(outboxId: string): NativeProposalRecord;
	/** A chat account of the owner. */
	chatAccount(): string;
	/** The hub's own signature on another state of the draft. */
	setState(draftId: string, state: "sent" | "discarded"): void;
	setRights(mask: number): void;
	/** One digest for each table that a save may touch. */
	tables(): Readonly<Record<string, string>>;
	close(): void;
}

const TABLES = [
	"accounts",
	"native_drafts",
	"native_draft_revisions",
	"native_draft_locks",
	"outbox",
	"audit_events",
	"events",
];

/** A real session with drafts and proposals that recompute their flags, and mail if it has tables. */
export async function openDraftApi(mailTables = true): Promise<DraftApi> {
	const storage = sessionFixture("draftyak-draft-api-");
	const key = storage.key();
	const f = await openNativeApi(storage, key);
	const { session, native } = f;
	const { store, audit, devices, identity, pins } = session;
	if (mailTables)
		for (const namespace of ["content", "rawcontent", "chatcontent", "replysources"])
			await store.migrate(namespace);
	const unconfirmed = await device(native);
	admit(native, unconfirmed);
	const client = await bootstrap(native);
	const user = owner(native);
	const plugins = await approvedPlugins({ store, audit, devices });
	const pluginInstanceId = await plugins.switchOn("email");
	await plugins.close();
	const box = mailbox({ store, audit, devices, key, ownerUserId: user, pluginInstanceId });
	const router = createNativeApiRouter(session);
	const facts = new Map<string, NativeProposalFacts>();
	const outbox = new NativeOutboxProposals(
		store,
		audit,
		key,
		box.revisions,
		devices,
		native.authorizer,
		identity,
		systemClock,
		{},
		{
			facts: (_tx, binding: DraftBinding) => facts.get(binding.draftId),
			flags: (tx, _binding, current: NativeRevision) =>
				computeDraftFlags(tx, box.replies, current, undefined, box.revisions),
		},
	);
	const verifier = new SendApprovalVerifier(store, audit, devices, native.authorizer, {
		identity,
		target: outbox,
		masterKey: key,
		clock: systemClock,
	});
	const challenges = new ChallengeService(store, audit, pins, devices, native.authorizer, {
		identity,
		send: verifier,
		clock: systemClock,
	});
	const stored = (id: string): NativeProposalRecord => {
		const record = outbox.write((tx) => outbox.get(tx, id));
		if (record === undefined) throw new Error("DYTEST proposal missing");
		return record;
	};
	const dispatch = (
		peer: TestDevice["peer"],
		method: string,
		path: string,
		body?: Uint8Array,
	): Answer => {
		const response = router.dispatch(peer, method, path, body);
		const text = Buffer.from(response.body).toString("utf8");
		return { status: response.status, text, value: JSON.parse(text) };
	};
	return {
		f,
		key,
		client,
		unconfirmed,
		user,
		box,
		router,
		outbox,
		get: (path, peer = client.peer) => dispatch(peer, "GET", path),
		post: (path, body, peer = client.peer) => dispatch(peer, "POST", path, body),
		save: (draftId, expectedRev, content, peer = client.peer) =>
			dispatch(
				peer,
				"POST",
				`/api/v1/drafts/${draftId}/revisions`,
				Buffer.from(JSON.stringify({ expectedRev, content })),
			),
		propose({ draft, revision }) {
			const content: DraftContent = revision.content;
			if (content.channel !== "email") throw new Error("DYTEST e-mail draft required");
			const { address: from } = box.account;
			const footer = "DYTEST footer";
			const base = { accountId: draft.accountId, conversationId: draft.conversationId };
			facts.set(draft.id, {
				...base,
				kind: "email",
				dataClass: "gmail.content",
				footer,
				inboundWatermark: null,
				email: { from, references: [] },
			});
			const now = Date.now();
			const record = outbox.propose(client.peer, {
				binding: { ...base, draftId: draft.id, channel: "email" },
				expectedRev: revision.rev,
				snapshot: {
					v: 1,
					hub: identity.hid,
					epoch: devices.currentState().epoch,
					outbox: newId(),
					account: draft.accountId,
					conversation: draft.conversationId,
					body: { text: content.body, footer },
					attachments: [],
					schedule: { kind: "now" },
					source: {
						draft: draft.id,
						rev: revision.rev,
						authors: box.revisions.current({ ...base, draftId: draft.id, channel: "email" })
							.authors,
					},
					kind: "email",
					email: {
						from,
						to: content.to,
						cc: content.cc,
						bcc: content.bcc,
						subject: content.subject,
						references: [],
					},
				},
				dataClass: "gmail.content",
				requiredApprovals: 1,
				requiredUsers: [user],
				undoWindowMs: 10_000,
				expiresAt: now + 3_600_000,
			});
			return stored(record.id);
		},
		async approve(id) {
			const challenge = challenges.issue(client.peer, {
				kind: "approval.send.v1",
				id,
				flagsAcked: requiredAckCodes(stored(id).flags),
			});
			const statement = parseStatement(
				challenge.kind,
				fromBase64Url(challenge.statement) ?? new Uint8Array(),
			);
			if (!statement) throw new Error("DYTEST statement missing");
			await challenges.accept(client.peer, challenge.kind, {
				statement: challenge.statement,
				signature: signStatement(challenge.kind, statement, client.privateKey),
				pin: PIN,
			});
			return stored(id);
		},
		stored,
		chatAccount() {
			const id = newId();
			box.database.write((scope) =>
				box.accounts.create(scope, {
					id,
					userId: user,
					pluginInstanceId: newId(),
					channel: "chat",
					teamId: "T1",
					selfUserId: "U1",
					alias: "dytest-chat",
					mode: "full",
					status: "active",
					deletionDeadline: null,
					historyLimitDays: 30,
					disclosureVersion: 1,
					createdAt: 1000,
				}),
			);
			return id;
		},
		setState(draftId, state) {
			store.write((tx) => {
				const row = tx.get<{ payload: string; audit_seq: number }>(
					"SELECT payload,audit_seq FROM main.native_drafts WHERE id=?",
					[draftId],
				);
				if (!row) throw new Error("DYTEST draft missing");
				const header = JSON.parse(row.payload);
				const payload = canonicalize({ ...header, draft: { ...header.draft, state } });
				const mac = signFixtureDraftRow({ key }, "header", { id: draftId, ...row, payload });
				tx.run("UPDATE main.native_drafts SET payload=?,mac=? WHERE id=?", [payload, mac, draftId]);
			});
		},
		setRights(mask) {
			store.write((tx) =>
				tx.run("UPDATE main.devices SET capabilities=? WHERE id=?", [mask, client.id ?? ""]),
			);
		},
		tables: () =>
			store.read((db) =>
				Object.fromEntries(
					TABLES.map((table) => {
						const rows = db.all(`SELECT * FROM main.${table}`).map((row) => JSON.stringify(row));
						return [table, createHash("sha256").update(rows.sort().join("\n")).digest("hex")];
					}),
				),
			),
		close() {
			challenges.lock();
			verifier.lock();
			destroyNativeOutboxProposals(outbox);
			box.destroy();
		},
	};
}
