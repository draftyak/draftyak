import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { CredentialValue } from "../../src/credentials/vault.ts";
import type { SendIssue } from "../../src/outbox/claim.ts";
import type { NativeBuiltinSendInput } from "../../src/outbox/renderers/index.ts";
import type { ClaimRequest } from "../../src/outbox/scheduler-ports.ts";
import type { SqlTransaction } from "../../src/store/store.ts";
import type { ExtensionMode } from "../extensions/modes.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";

requireLoopbackNetworkGuard();
type Renderers = typeof import("../../src/outbox/renderers/index.ts");
const builds = vi.hoisted(() => ({
	inputs: [] as unknown[],
	/** Replaces what one build starts from, counted from one. */
	replace: undefined as undefined | ((input: unknown, count: number) => unknown),
	/** How many attachments were read. */
	files: 0,
}));
vi.mock("../../src/outbox/attachment-bytes.ts", async (load) => {
	const actual = await load<typeof import("../../src/outbox/attachment-bytes.ts")>();
	return {
		...actual,
		readNativeAttachmentBytes: (...args: Parameters<typeof actual.readNativeAttachmentBytes>) => {
			builds.files++;
			return actual.readNativeAttachmentBytes(...args);
		},
	};
});
vi.mock("../../src/outbox/renderers/index.ts", async (load) => {
	const actual = await load<Renderers>();
	return {
		...actual,
		renderNativeBuiltinSend: async (input: NativeBuiltinSendInput) => {
			builds.inputs.push(input);
			const changed = await builds.replace?.(input, builds.inputs.length);
			return actual.renderNativeBuiltinSend((changed as typeof input | undefined) ?? input);
		},
	};
});
const { sha256Hex } = await import("@draftyak/protocol/hash");
const { EXTENSION_MODES } = await import("../extensions/modes.ts");
const { native } = await import("../identity/challenges-fixture.ts");
const { approvalRows, everything, itemRow, resignItem, restart, setWall, tamper } = await import(
	"./claim-fixture.ts"
);
const {
	allow,
	approved,
	attach,
	attemptOf,
	claimDuring,
	claimItem,
	credential,
	credentialOf,
	portFixture,
	refused,
	renewToken,
	requestFor,
} = await import("./claim-port-fixture.ts");
const { policyHub, REFUSALS } = await import("./extension-sets.ts");
const { ACCOUNT_B, observe, OUTBOX_1, READ_1 } = await import("./scheduler-fixture.ts");
const { revokePinScope } = await import("../../src/authz/scopes.ts");
const { advanceEpochForRestore } = await import("../../src/identity/devices.ts");
const { createSendClaims, hasNewReply } = await import("../../src/outbox/claim.ts");
const { resetNativeOutboxProposalsForRestoreInTransaction } = await import(
	"../../src/outbox/propose.ts"
);
const { renderNativeBuiltinSend } = await import("../../src/outbox/renderers/index.ts");

type Port = Awaited<ReturnType<typeof portFixture>>;
type Item = Awaited<ReturnType<typeof approved>>;
const CASES = [
	["email", "now"],
	["email", "at"],
	["chat", "now"],
	["chat", "at"],
] as const;
const STATE = { kind: "refused", reason: "state" },
	POLICY = { kind: "refused", reason: "policy" },
	WINDOW = { kind: "refused", reason: "window" },
	FENCED = { kind: "refused", reason: "fenced" },
	VOIDED = { kind: "refused", reason: "voided" },
	BUSY = { kind: "busy", retryInMs: 1_000 };
const open: Port[] = [];
const common = new Map<ExtensionMode | undefined, Port>();
/**
 * One hub for every test that leaves it usable, or one for each set of modules. Each item has an
 * account of its own.
 */
async function shared(mode?: ExtensionMode): Promise<Port> {
	const p = common.get(mode) ?? (await (mode ? policyHub(mode) : portFixture()));
	common.set(mode, p);
	return p;
}
async function setup(): Promise<Port> {
	const p = await portFixture();
	open.push(p);
	return p;
}
afterEach(async () => {
	builds.inputs.splice(0);
	builds.replace = undefined;
	builds.files = 0;
	for (const p of common.values()) {
		p.asked.splice(0);
		Object.assign(p, { answer: allow, during: undefined });
	}
	for (const p of open.splice(0)) await p.close();
});
afterAll(async () => {
	for (const p of common.values()) await p.close();
});
const run = ({ f }: Port, sql: string, ...values: (string | number)[]): unknown =>
	f.native.store.write((tx) => tx.run(sql, values));
const recordOf = ({ f }: Port, id: string) => {
	const record = f.target.write((tx) => f.target.get(tx, id));
	if (!record) throw new Error("DYTEST outbox item missing");
	return record;
};
const actions = ({ f }: Port, after: number): string[] =>
	f.native.store
		.read((db) =>
			db.all<{ action: string }>("SELECT action FROM main.audit_events WHERE seq>? ORDER BY seq", [
				after,
			]),
		)
		.map(({ action }) => action);
/** The time of a message that arrives right now, as its provider writes it. */
const arriving = ({ f }: Port, channel: "email" | "chat"): string =>
	channel === "email" ? String(f.time.wall) : (f.time.wall / 1_000).toFixed(6);
const expectClaimed = (p: Port, item: Item, result: unknown): void => {
	const attempt = attemptOf(p, item.id);
	expect(attempt?.state).toBe("ISSUED");
	expect(result).toEqual({
		kind: "claimed",
		attempt: {
			id: attempt?.id,
			outboxId: item.id,
			ticketId: attempt?.ticket.id,
			state: "ISSUED",
			updatedAt: p.f.time.wall,
		},
	});
	expect(itemRow(p.f, item.id).state).toBe("SENDING");
};
const expectUntouched = (p: Port, item: Item): void => {
	expect(attemptOf(p, item.id)).toBeUndefined();
	expect(itemRow(p.f, item.id).state).toBe(item.kind === "now" ? "APPROVED" : "SCHEDULED");
	expect(approvalRows(p.f, item.id)).toMatchObject([{ consumed_at: null, voided_at: null }]);
};

describe.each(CASES)("claiming an approved item (%s, %s)", (channel, kind) => {
	it("moves it to SENDING and stores its only ticket in the same write", async () => {
		const p = await shared(),
			item = await approved(p, kind, channel),
			record = recordOf(p, item.id),
			result = await claimItem(p, item);
		expectClaimed(p, item, result);
		const { wall } = p.f.time;
		expect(attemptOf(p, item.id)).toMatchObject({
			accountId: item.binding.accountId,
			credentialKind: channel === "email" ? "gmail-oauth" : "slack-token",
			credentialGeneration: 1,
			epoch: record.snapshot.epoch,
			contentHash: record.contentHash,
			flagsHash: record.flagsHash,
			notBefore: item.notBefore,
			deliverBy: item.deliverBy,
			issuedAt: wall,
			ticket: {
				outboxId: item.id,
				instanceId: p.f.readAccount(item.binding.accountId)?.account.pluginInstanceId,
				method: "POST",
				url:
					channel === "email"
						? expect.stringMatching(/^https:\/\/gmail\.googleapis\.com\//)
						: "https://slack.com/api/chat.postMessage",
			},
		});
		expect(approvalRows(p.f, item.id)).toMatchObject([{ consumed_at: wall, voided_at: null }]);
		expect(actions(p, item.input.version).slice(-4)).toEqual([
			"approval.consumed",
			"draft.freeze_consumed",
			"outbox.claimed",
			"send.issued",
		]);
		expect(await refused(p, () => claimItem(p, item))).toEqual(FENCED);
	});

	it("stores the approved message, rendered with this claim's own stamp", async () => {
		const p = await shared(),
			item = await approved(p, kind, channel),
			{ snapshot } = recordOf(p, item.id),
			issues: SendIssue[] = [],
			port = createSendClaims({
				...p.options,
				issuers: {
					[channel]: (
						tx: Parameters<typeof p.options.attempts.insertInTransaction>[0],
						issue: SendIssue,
					) => {
						issues.push(issue);
						p.options.attempts.insertInTransaction(tx, issue.ticket);
					},
				},
			});
		expectClaimed(p, item, await claimItem(p, item, {}, port));
		const [issue] = issues,
			attempt = attemptOf(p, item.id);
		if (!issue || !attempt || issues.length !== 1) throw new Error("DYTEST one issue required");
		expect(issue.snapshot).toEqual(snapshot);
		expect(issue.stamp.dateMs).toBe(Math.floor(p.f.time.wall / 1_000) * 1_000);
		const again = await renderNativeBuiltinSend({
				snapshot,
				profile: channel === "email" ? "gmail-v1" : "slack-v1",
				declaration: { render: channel === "email" ? "gmail-rfc5322" : "slack-postmessage" },
				stamp: issue.stamp,
				attachments: [],
			}),
			body = Buffer.from(attempt.body);
		expect(body.equals(Buffer.from(again.body))).toBe(true);
		expect(attempt.headers).toEqual(again.headers);
		expect(body.toString()).toContain("DYTEST draft body");
		if (channel === "email") expect(body.toString()).toContain(issue.stamp.messageId);
	});

	it("lets one of two simultaneous claims win", async () => {
		const p = await shared(),
			item = await approved(p, kind, channel),
			other = createSendClaims(p.options),
			results = await Promise.all([claimItem(p, item), claimItem(p, item, {}, other)]),
			won = results.filter((result) => result.kind === "claimed");
		expect(won).toHaveLength(1);
		expect(results).toContainEqual(FENCED);
		expectClaimed(p, item, won[0]);
		expect(p.asked).toHaveLength(2);
	});

	it.each(EXTENSION_MODES)(
		"asks the send policy last, about exactly this message, with no transaction open (%s)",
		async (mode) => {
			const p = await shared(mode),
				item = await approved(p, kind, channel),
				{ snapshot, flags, userId, accountId } = recordOf(p, item.id);
			p.asked.splice(0);
			p.answer = () => {
				expect(builds.inputs).toHaveLength(2);
				run(p, "UPDATE main.approval_pins SET failures=0");
				return { kind: "require", approvals: 1 };
			};
			expectClaimed(p, item, await claimItem(p, item));
			expect(p.asked).toEqual([{ phase: "claim", snapshot, flags, userId, accountId }]);
		},
	);
});

describe("a claim that is refused", () => {
	describe.each(EXTENSION_MODES)("by a policy among the modules of the %s set", (mode) => {
		it.each(REFUSALS)("stores nothing if the policy %s", async (_, answer) => {
			const p = await shared(mode),
				item = await approved(p, "now", "email");
			p.answer = answer;
			expect(await refused(p, () => claimItem(p, item))).toEqual(POLICY);
			expectUntouched(p, item);
			p.answer = allow;
			expectClaimed(p, item, await claimItem(p, item));
		});
	});

	it("does not trust the policy service's own decision beyond its two words", async () => {
		const p = await shared(),
			item = await approved(p, "now", "email");
		for (const decision of [
			{ kind: "deny", policies: [] },
			{ kind: "require", approvals: 1, roles: ["dytest"] },
			{ kind: "require", approvals: 2, roles: [] },
			{ kind: "require", approvals: Number.NaN, roles: [] },
			undefined,
		]) {
			const port = createSendClaims({
				...p.options,
				policy: { evaluateSendPolicy: async () => decision as never },
			});
			expect(await refused(p, () => claimItem(p, item, {}, port))).toEqual(
				decision ? POLICY : STATE,
			);
		}
		expectUntouched(p, item);
	});

	it.each<[string, (p: Port, item: Item) => unknown]>([
		[
			"the hub moved to a new epoch",
			(p) =>
				p.f.native.store.write((tx) => {
					tx.run("DELETE FROM main.approval_pins WHERE user_id=?", [native.owner(p.f.native)]);
					advanceEpochForRestore(p.f.native.registry, tx);
				}),
		],
		[
			"the approving device was revoked",
			async ({ f }) => {
				const { pins, registry, store } = f.native,
					id = native.idOf(f.device),
					proof = await pins.verify(native.owner(f.native), native.PIN, revokePinScope(id));
				store.write((tx) => registry.revoke(tx, id, { kind: "device", id, proof }));
			},
		],
		[
			"the account became read-only",
			({ f }, { binding }) =>
				f.replaceAccount(binding.accountId, (value) => ({ ...value, mode: "read_only" })),
		],
		[
			"the credential was removed",
			({ f, options: { vault } }, item) =>
				f.native.store.write((tx) => {
					const { reference } = vault.describeBindingInTransaction(tx, credentialOf(item));
					vault.invalidateInTransaction(tx, reference, credentialOf(item), "disconnect");
				}),
		],
		[
			"the item was reset",
			({ f }) =>
				f.target.write((tx) => resetNativeOutboxProposalsForRestoreInTransaction(f.target, tx)),
		],
		[
			"the approval was altered",
			({ f }, item) => tamper(f, "approvals", `SET consumed_at=1 WHERE outbox_id='${item.id}'`),
		],
	])("stores nothing if, while it waits, %s", async (_, change) => {
		const p = await setup(),
			item = await approved(p, "at", "email");
		expect(await claimDuring(p, item, () => change(p, item))).toEqual(STATE);
		expect(attemptOf(p, item.id)).toBeUndefined();
	});

	it.each<[string, (p: Port, item: Item) => unknown, Record<string, unknown>]>([
		[
			"the account changed",
			({ f }, { binding }) =>
				f.replaceAccount(binding.accountId, (value) => ({ ...value, alias: "dytest-renamed" })),
			{ credentialGeneration: 1 },
		],
		[
			"the credential was replaced",
			({ f, options: { vault } }, item) =>
				f.native.store.write((tx) => {
					const owner = credentialOf(item),
						{ reference } = vault.describeBindingInTransaction(tx, owner);
					vault.replaceInTransaction(tx, reference, owner, credential("email", "DYTEST-next"));
				}),
			{ credentialGeneration: 2 },
		],
	])("starts over if, while it waits, %s", async (_, change, stored) => {
		const p = await shared(),
			item = await approved(p, "at", "email");
		expect(await claimDuring(p, item, () => change(p, item))).toEqual(BUSY);
		expectUntouched(p, item);
		expectClaimed(p, item, await claimItem(p, item));
		expect(attemptOf(p, item.id)).toMatchObject(stored);
	});

	it("needs the account's plugin to be on, from the first look to the write", async () => {
		const p = await setup(),
			item = await approved(p, "at", "email"),
			plugin = p.f.readAccount(item.binding.accountId)?.account.pluginInstanceId,
			asked: string[] = [];
		let on: unknown;
		const port = createSendClaims({
			...p.options,
			isPluginOn: (tx, pluginInstanceId) => {
				tx.get("SELECT 1");
				asked.push(pluginInstanceId);
				return on as boolean;
			},
		});
		for (on of [false, undefined, "true"])
			expect(await refused(p, () => claimItem(p, item, {}, port))).toEqual(STATE);
		on = true;
		const off = () => {
			on = false;
		};
		expect(await claimDuring(p, item, off, port)).toEqual(STATE);
		on = true;
		expect(await claimItem(p, item, {}, port)).toMatchObject({ kind: "claimed" });
		expect(new Set(asked)).toEqual(new Set([plugin]));
	});

	it.each([
		["lets it go", allow],
		["refuses it", () => ({ kind: "deny" })],
	])("reports the winner's attempt if the policy %s after another claim", async (_, answer) => {
		const p = await shared(),
			item = await approved(p, "at", "email"),
			other = createSendClaims({
				...p.options,
				policy: { evaluateSendPolicy: async () => ({ kind: "require", approvals: 1, roles: [] }) },
			});
		p.answer = answer;
		let won: unknown;
		expect(
			await claimDuring(p, item, async () => {
				won = await claimItem(p, item, {}, other);
			}),
		).toEqual(FENCED);
		expectClaimed(p, item, won);
	});

	it.each(["now", "at"] as const)(
		"takes nothing but the item that the caller means (%s)",
		async (kind) => {
			const p = await shared(),
				item = await approved(p, kind, "email"),
				from = kind === "now" ? "SCHEDULED" : "APPROVED",
				second = observe(p.f.time.wall, {
					requestWall: p.f.time.wall,
					requestMono: p.f.time.mono,
					responseWall: p.f.time.wall,
					responseMono: p.f.time.mono,
				}),
				window = { notBefore: item.notBefore, deliverBy: item.deliverBy };
			for (const [change, expected] of [
				[{ outboxId: OUTBOX_1 }, STATE],
				[{ accountId: ACCOUNT_B }, STATE],
				[{ from, second }, STATE],
				[{ from: "RETRY_WAIT", second }, STATE],
				[{ window: { ...window, notBefore: window.notBefore - 1 } }, WINDOW],
				[{ window: { ...window, deliverBy: window.deliverBy + 1 } }, WINDOW],
			] as const)
				expect(await refused(p, () => claimItem(p, item, change))).toEqual(expected);
			expect(p.asked).toEqual([]);
			expectUntouched(p, item);
		},
	);

	it("stores nothing for a caller that gave up", async () => {
		const p = await shared(),
			item = await approved(p, "now", "email"),
			before = new AbortController(),
			building = new AbortController();
		before.abort();
		expect(await refused(p, () => claimItem(p, item, {}, p.port, before.signal))).toEqual(BUSY);
		expect(builds.inputs).toEqual([]);
		builds.replace = () => building.abort();
		expect(await refused(p, () => claimItem(p, item, {}, p.port, building.signal))).toEqual(BUSY);
		expect(p.asked).toEqual([]);
		builds.replace = undefined;
		for (const answer of [() => ({ kind: "deny" }), allow]) {
			const waiting = new AbortController();
			p.answer = answer;
			expect(await claimDuring(p, item, () => waiting.abort(), p.port, waiting.signal)).toEqual(
				BUSY,
			);
		}
		expectUntouched(p, item);
		expectClaimed(p, item, await claimItem(p, item));
	});
});

describe("the claim's window", () => {
	it("follows the hub's clock for an immediate item", async () => {
		const p = await shared(),
			early = await approved(p, "now", "email"),
			last = await approved(p, "now", "email"),
			late = await approved(p, "now", "email");
		setWall(p.f, early.notBefore - 5_000);
		expect(await refused(p, () => claimItem(p, early))).toEqual({ kind: "busy", retryInMs: 5_000 });
		setWall(p.f, early.notBefore - 1);
		expect(await refused(p, () => claimItem(p, early))).toEqual(BUSY);
		expect(p.asked).toEqual([]);
		setWall(p.f, early.notBefore);
		expectClaimed(p, early, await claimItem(p, early));
		setWall(p.f, last.deliverBy - 1);
		expectClaimed(p, last, await claimItem(p, last));
		for (const at of [late.deliverBy, late.deliverBy + 1]) {
			setWall(p.f, at);
			expect(await refused(p, () => claimItem(p, late))).toEqual(WINDOW);
		}
		expectUntouched(p, late);
	});

	it("follows that clock also for an item whose last change is later", async () => {
		const p = await shared(),
			item = await approved(p, "now", "email"),
			updatedAt = item.deliverBy + 1;
		resignItem(p.f, item.id, (payload) => Object.assign(payload, { updatedAt }));
		setWall(p.f, item.notBefore - 1);
		expect(await refused(p, () => claimItem(p, item))).toEqual(BUSY);
		setWall(p.f, item.notBefore);
		expectClaimed(p, item, await claimItem(p, item));
		expect(attemptOf(p, item.id)).toMatchObject({ issuedAt: item.notBefore });
		expect(recordOf(p, item.id)).toMatchObject({ updatedAt });
	});

	it("follows the later clock at the end of a scheduled item and the earlier one at its start", async () => {
		const p = await shared(),
			item = await approved(p, "at", "email"),
			last = await approved(p, "at", "email"),
			{ notBefore, deliverBy } = item;
		setWall(p.f, notBefore + 1_000);
		expect(await refused(p, () => claimItem(p, item, { providerTime: notBefore - 1_000 }))).toEqual(
			BUSY,
		);
		setWall(p.f, notBefore - 1);
		expect(await refused(p, () => claimItem(p, item, { providerTime: notBefore }))).toEqual(BUSY);
		setWall(p.f, last.deliverBy - 1_000);
		expectClaimed(p, last, await claimItem(p, last));
		setWall(p.f, deliverBy - 2_000);
		expect(await refused(p, () => claimItem(p, item, { providerTime: deliverBy }))).toEqual(WINDOW);
		expect(p.asked).toHaveLength(1);
		expectUntouched(p, item);
	});

	it("waits if the provider's time is not this account's, too old or far from the hub's", async () => {
		const p = await shared(),
			item = await approved(p, "at", "email"),
			{ wall, mono } = p.f.time,
			times = { requestWall: wall, requestMono: mono, responseWall: wall, responseMono: mono },
			checked = { early: wall, late: wall },
			wait = { kind: "busy", retryInMs: 15_000 };
		for (const second of [
			observe(wall, times, READ_1, ACCOUNT_B),
			observe(wall + 200_000, times, READ_1, item.binding.accountId),
			observe(wall - 200_000, times, READ_1, item.binding.accountId),
		])
			expect(await refused(p, () => claimItem(p, item, { second, checked }))).toEqual(wait);
		const request = requestFor(p, item);
		setWall(p.f, wall + 10_001);
		expect(await refused(p, () => p.port.claim(request, new AbortController().signal))).toEqual(
			wait,
		);
		expect(p.asked).toEqual([]);
	});

	it("is checked again after the policy's answer, with both clocks", async () => {
		const p = await shared(),
			item = await approved(p, "now", "email"),
			scheduled = await approved(p, "at", "email"),
			{ time } = p.f;
		setWall(p.f, item.notBefore + 5_000);
		expect(
			await claimDuring(p, item, () => {
				time.wall += 5_001;
			}),
		).toEqual(BUSY);
		expect(
			await claimDuring(p, item, () => {
				time.wall -= 1;
			}),
		).toEqual(BUSY);
		expect(await claimDuring(p, item, () => setWall(p.f, item.deliverBy))).toEqual(WINDOW);
		expectUntouched(p, item);
		setWall(p.f, scheduled.notBefore);
		expect(await claimDuring(p, scheduled, () => setWall(p.f, time.wall + 10_001))).toEqual({
			kind: "busy",
			retryInMs: 15_000,
		});
		expectUntouched(p, scheduled);
		expectClaimed(p, scheduled, await claimItem(p, scheduled));
	});

	it("never passes on a time before the one that the caller's check admitted", async () => {
		const p = await shared(),
			item = await approved(p, "now", "email");
		setWall(p.f, item.notBefore + 5_000);
		const { checked } = requestFor(p, item);
		for (const change of [
			{ ...checked, early: checked.early + 1 },
			{ ...checked, late: checked.late + 1 },
		])
			expect(await refused(p, () => claimItem(p, item, { checked: change }))).toEqual(BUSY);
		expectClaimed(p, item, await claimItem(p, item, { checked }));
	});
});

describe("a reply that arrived since the approval", () => {
	it.each(["email", "chat"] as const)(
		"holds back a scheduled item that waits for it (%s)",
		async (channel) => {
			const p = await shared(),
				waits = await approved(p, "at", channel),
				ignores = await approved(p, "at", channel, { holdIfNewInbound: false });
			setWall(p.f, Math.max(waits.notBefore, ignores.notBefore));
			const newest = arriving(p, channel);
			for (const newestInbound of [newest, "DYTEST no time"])
				expect(await refused(p, () => claimItem(p, waits, { newestInbound }))).toEqual(VOIDED);
			expect(p.asked).toEqual([]);
			expectUntouched(p, waits);
			expectClaimed(p, ignores, await claimItem(p, ignores, { newestInbound: newest }));
			expectClaimed(p, waits, await claimItem(p, waits));
		},
	);

	it("does not hold back an immediate item", async () => {
		const p = await shared(),
			item = await approved(p, "now", "email");
		expectClaimed(p, item, await claimItem(p, item, { newestInbound: arriving(p, "email") }));
	});

	it.each(["was stored before the claim", "is stored while the claim asks the send policy"])(
		"counts as well if only the hub's own data shows it and it %s",
		async (when) => {
			const p = await setup(),
				{ providers } = p.f;
			if (!providers) throw new Error("DYTEST providers missing");
			let newest: number | undefined;
			const { verifier, challenges } = restart(p.f, {
					...providers,
					facts: (...args) => {
						const facts = providers.facts(...args);
						return facts && newest ? { ...facts, inboundWatermark: newest } : facts;
					},
				}),
				port = createSendClaims({ ...p.options, target: p.f.target, verifier });
			Object.assign(p.f, { challenges });
			const waits = await approved(p, "at", "chat"),
				ignores = await approved(p, "at", "chat", { holdIfNewInbound: false }),
				seen = recordOf(p, waits.id).inboundWatermark ?? 0,
				arrives = () => {
					newest = seen + 1;
				};
			setWall(p.f, Math.max(waits.notBefore, ignores.notBefore));
			if (when === "was stored before the claim") {
				arrives();
				expect(await refused(p, () => claimItem(p, waits, {}, port))).toEqual(VOIDED);
				expect(p.asked).toEqual([]);
			} else expect(await claimDuring(p, waits, arrives, port)).toEqual(VOIDED);
			expectUntouched(p, waits);
			expectClaimed(p, ignores, await claimItem(p, ignores, {}, port));
			newest = seen;
			expectClaimed(p, waits, await claimItem(p, waits, {}, port));
		},
	);

	it("is one that is newer than what the approval had seen", async () => {
		const p = await shared(),
			{ snapshot } = recordOf(p, (await approved(p, "at", "email")).id),
			seen = 1_000,
			record = { snapshot, inboundWatermark: seen };
		expect(hasNewReply(record, seen + 1)).toBe(true);
		expect(hasNewReply(record, seen)).toBe(false);
		expect(hasNewReply(record, seen - 1)).toBe(false);
		expect(hasNewReply(record, null)).toBe(false);
		expect(hasNewReply(record, undefined)).toBe(true);
		expect(hasNewReply({ snapshot, inboundWatermark: null }, 1)).toBe(true);
	});
});

describe("the request that a claim builds", () => {
	const notes = { filename: "DYTEST notes.txt", contentType: "text/plain" },
		bytes = Buffer.from("DYTEST attachment line\n".repeat(400));

	it("carries the attachments that the approval names and leaves no copy of them", async () => {
		const p = await shared(),
			second = Buffer.from("DYTEST second file"),
			item = await approved(p, "now", "email", {
				prepare: (candidate) =>
					attach(p, candidate, [
						{ ...notes, bytes },
						{ ...notes, filename: "DYTEST second.txt", bytes: second },
					]),
			});
		expectClaimed(p, item, await claimItem(p, item));
		const body = Buffer.from(attemptOf(p, item.id)?.body ?? []).toString("latin1");
		for (const file of [bytes, second])
			expect(body.replaceAll("\r\n", "")).toContain(file.toString("base64"));
		expect(body.indexOf("DYTEST notes.txt")).toBeLessThan(body.indexOf("DYTEST second.txt"));
		const [input] = builds.inputs as NativeBuiltinSendInput[];
		expect(input?.attachments.map((file) => file.byteLength)).toEqual([
			bytes.length,
			second.length,
		]);
		expect(input?.attachments.every((file) => file.every((byte) => byte === 0))).toBe(true);
	});

	it("is not sent without them", async () => {
		const p = await shared(),
			absent = await approved(p, "now", "email", {
				prepare: (candidate) =>
					attach(p, candidate, [
						{ ...notes, bytes },
						{ ...notes, bytes, missing: { size: bytes.length } },
					]),
			});
		expect(await refused(p, () => claimItem(p, absent))).toEqual(STATE);
		expect(builds).toMatchObject({ files: 2, inputs: [] });
		expect(p.asked).toEqual([]);
		expectUntouched(p, absent);
	});

	it("is refused before any attachment is read if they are too large together", async () => {
		const p = await shared(),
			missing = { size: 20_000_000 },
			item = await approved(p, "now", "email", {
				prepare: (candidate) =>
					attach(p, candidate, [
						{ ...notes, bytes, missing },
						{ ...notes, bytes, missing },
					]),
			});
		expect(await refused(p, () => claimItem(p, item))).toEqual(STATE);
		expect(builds.files).toBe(0);
		expectUntouched(p, item);
	});

	it("is refused if a second build differs from the first", async () => {
		const p = await shared(),
			item = await approved(p, "now", "email");
		builds.replace = (input, count) => {
			const { stamp, ...rest } = input as NativeBuiltinSendInput & { stamp: SendIssue["stamp"] };
			return count === 2
				? { ...rest, stamp: { ...stamp, messageId: "<dytest-other@draftyak.invalid>" } }
				: undefined;
		};
		expect(await refused(p, () => claimItem(p, item))).toEqual(STATE);
		expect(builds.inputs).toHaveLength(2);
		expect(p.asked).toEqual([]);
		expectUntouched(p, item);
	});

	it("is refused if it cannot be built", async () => {
		const p = await shared(),
			item = await approved(p, "now", "chat", {
				prepare: ({ input }) => {
					if (input.snapshot.kind === "chat")
						Object.assign(input.snapshot.chat, { channelId: "DYTEST-channel" });
					return input;
				},
			});
		expect(await refused(p, () => claimItem(p, item))).toEqual(STATE);
		expect(p.asked).toEqual([]);
	});

	it("has a stamp of its own in every claim", async () => {
		const p = await shared(),
			item = await approved(p, "now", "email");
		p.answer = () => ({ kind: "deny" });
		await claimItem(p, item);
		await claimItem(p, item);
		const stamps = (builds.inputs as { stamp: SendIssue["stamp"] }[]).map(({ stamp }) => stamp);
		expect(stamps).toHaveLength(4);
		expect(stamps[1]).toEqual(stamps[0]);
		expect(stamps[2]?.messageId).not.toBe(stamps[0]?.messageId);
	});
});

describe("a credential that a send can't use yet", () => {
	/** Starts a refresh that waits until the test ends it. */
	async function refresh(p: Port, item: Item) {
		const reference = renewToken(p, item, 120_000),
			started = Promise.withResolvers<void>(),
			answer = Promise.withResolvers<CredentialValue>(),
			request = {
				requestClass: "read" as const,
				refreshAheadMs: 300_000,
				refresh: () => {
					started.resolve();
					return answer.promise;
				},
			},
			over = p.options.vault
				.withCredential(reference, credentialOf(item), request, () => undefined)
				.catch(() => undefined);
		await started.promise;
		return { answer, over };
	}

	it("makes a claim wait while it is being refreshed", async () => {
		const p = await shared(),
			item = await approved(p, "now", "email"),
			{ answer, over } = await refresh(p, item);
		expect(await refused(p, () => claimItem(p, item))).toEqual(BUSY);
		answer.resolve(credential("email", "DYTEST-next"));
		await over;
		expectClaimed(p, item, await claimItem(p, item));
	});

	it("refuses a claim after a refresh that was cut off", async () => {
		const p = await shared(),
			item = await approved(p, "now", "email"),
			{ answer, over } = await refresh(p, item);
		answer.reject(new Error("DYTEST cut off"));
		await over;
		expect(await refused(p, () => claimItem(p, item))).toEqual(STATE);
		expectUntouched(p, item);
	});

	it("makes a claim wait if the token ends before the ticket does", async () => {
		const p = await shared(),
			item = await approved(p, "now", "email");
		for (const lifetimeMs of [-1_000, 30_000]) {
			renewToken(p, item, lifetimeMs);
			expect(await refused(p, () => claimItem(p, item))).toEqual({
				kind: "busy",
				retryInMs: 15_000,
			});
		}
		expectUntouched(p, item);
		renewToken(p, item, 3_600_000);
		expectClaimed(p, item, await claimItem(p, item));
	});
});

describe("a channel's own way to store a ticket", () => {
	it("is used for that channel only", async () => {
		const p = await shared(),
			email = await approved(p, "now", "email"),
			chat = await approved(p, "now", "chat"),
			seen: string[] = [],
			port = createSendClaims({
				...p.options,
				issuers: {
					email: (tx, { ticket, snapshot }) => {
						seen.push(snapshot.kind);
						p.options.attempts.insertInTransaction(tx, ticket);
					},
				},
			});
		expectClaimed(p, chat, await claimItem(p, chat, {}, port));
		expect(seen).toEqual([]);
		expectClaimed(p, email, await claimItem(p, email, {}, port));
		expect(seen).toEqual(["email"]);
	});

	it("undoes the whole claim if it fails or stores no ticket", async () => {
		const p = await shared(),
			item = await approved(p, "now", "email");
		for (const issuer of [
			(tx, { ticket }) => {
				p.options.attempts.insertInTransaction(tx, ticket);
				throw new Error("DYTEST issuer failed");
			},
			() => undefined,
			(tx, { ticket }) => {
				p.options.attempts.insertInTransaction(tx, { ...ticket, outboxId: OUTBOX_1 });
			},
			(tx, { ticket }) => {
				p.options.attempts.insertInTransaction(tx, ticket);
				const row = p.options.attempts.find(tx, "outbox_id", ticket.outboxId);
				if (row) p.options.attempts.transition(tx, row, "EXPIRED");
			},
			// A bound function doesn't show that it is async.
			(async (tx: SqlTransaction, { ticket }: SendIssue) => {
				p.options.attempts.insertInTransaction(tx, ticket);
				await Promise.resolve();
				tx.run("UPDATE main.approval_pins SET failures=0");
			}).bind(undefined),
		] satisfies NonNullable<typeof p.options.issuers>["email"][]) {
			const port = createSendClaims({ ...p.options, issuers: { email: issuer } });
			expect(await refused(p, () => claimItem(p, item, {}, port))).toEqual(STATE);
		}
		expectUntouched(p, item);
		expectClaimed(p, item, await claimItem(p, item));
	});

	it("has to store exactly the ticket that it was given, and no second one", async () => {
		const p = await shared(),
			{ attempts } = p.options,
			item = await approved(p, "now", "email"),
			other = await approved(p, "now", "email"),
			body = Buffer.from("DYTEST something else"),
			changes: ((ticket: SendIssue["ticket"]) => Partial<SendIssue["ticket"]>)[] = [
				({ deliverBy }) => ({ deliverBy: deliverBy + 1 }),
				({ notBefore }) => ({ notBefore: (notBefore ?? 0) - 1 }),
				() => ({ body, approvedBodySha256: sha256Hex(body) }),
				({ url }) => ({ url: `${url}?dytest=1` }),
				() => ({ contentHash: "0".repeat(64) }),
			];
		setWall(p.f, Math.max(item.notBefore, other.notBefore));
		let stored = 0;
		const claimWith = (...tickets: typeof changes) =>
			claimItem(
				p,
				item,
				{},
				createSendClaims({
					...p.options,
					issuers: {
						email: (tx, { ticket }) => {
							for (const change of tickets) {
								attempts.insertInTransaction(tx, { ...ticket, ...change(ticket) });
								stored++;
							}
						},
					},
				}),
			);
		for (const change of changes)
			expect(await refused(p, () => claimWith(change)), String(change)).toEqual(STATE);
		expect(
			await refused(p, () =>
				claimWith(
					() => ({}),
					() => ({ outboxId: other.id }),
				),
			),
		).toEqual(STATE);
		expect(stored).toBe(changes.length + 2);
		for (const left of [item, other]) {
			expectUntouched(p, left);
			expectClaimed(p, left, await claimItem(p, left));
		}
	});
});

describe("the claim port", () => {
	const code = async (work: () => unknown): Promise<unknown> => {
		try {
			await work();
		} catch (error) {
			return (error as { code?: unknown }).code;
		}
		return undefined;
	};

	it("refuses a malformed request before it reads anything", async () => {
		const p = await shared(),
			item = await approved(p, "at", "email"),
			good = requestFor(p, item),
			{ newestInbound: _, ...missing } = good,
			before = everything(p.f),
			reading = { get: () => item.id, enumerable: true };
		for (const request of [
			null,
			"DYTEST",
			missing,
			{ ...good, extra: 1 },
			new Proxy(good, {}),
			Object.defineProperty({ ...good }, "outboxId", reading),
			{ ...good, outboxId: "DYTEST" },
			{ ...good, accountId: "DYTEST" },
			{ ...good, from: "SENDING" },
			{ ...good, second: null },
			{ ...good, second: { ...good.second } },
			{ ...good, window: null },
			{ ...good, window: { ...good.window, notBefore: -1 } },
			{ ...good, window: { ...good.window, deliverBy: Number.NaN } },
			{ ...good, checked: { early: good.checked.early } },
			{ ...good, checked: { ...good.checked, late: 1.5 } },
			{ ...good, newestInbound: 1 },
		] as ClaimRequest[])
			expect(await code(() => p.port.claim(request, new AbortController().signal))).toBe(
				"INVALID_INPUT",
			);
		expect(everything(p.f)).toEqual(before);
		expect(p.asked).toEqual([]);
	});

	it("only connects parts of one store, and no issuer or plugin check that works later", async () => {
		const p = await setup(),
			q = await setup();
		for (const change of [
			{ target: q.f.target },
			{ verifier: q.f.verifier },
			{ revisions: q.f.revisions },
			{ attempts: q.options.attempts },
			{ store: q.f.native.store },
			{ issuers: { chat: async () => undefined } },
			{ isPluginOn: async () => true },
			{ isPluginOn: undefined },
		] as unknown as Partial<typeof p.options>[])
			expect(await code(() => createSendClaims({ ...p.options, ...change }))).toBe(
				"SCHEDULER_CONFIG",
			);
		const item = await approved(p, "now", "email");
		for (const change of [{ accounts: q.f.accounts }, { vault: q.options.vault }]) {
			const port = createSendClaims({ ...p.options, ...change });
			expect(await refused(p, () => claimItem(p, item, {}, port))).toEqual(STATE);
		}
	});

	it("reports a store that failed as a failure, not as a refusal", async () => {
		const p = await setup(),
			item = await approved(p, "now", "email");
		let nested: Promise<unknown> | undefined;
		p.f.native.store.write(() => {
			nested = code(() => claimItem(p, item));
		});
		expect(await nested).toBe("SCHEDULER_STORE");
		expect(p.asked).toEqual([]);
		p.during = () => p.options.attempts.destroy();
		expect(await code(() => claimItem(p, item))).toBe("SCHEDULER_STORE");
		expect(itemRow(p.f, item.id).state).toBe("APPROVED");
	});
});
