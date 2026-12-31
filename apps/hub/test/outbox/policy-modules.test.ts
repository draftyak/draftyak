import { HOSTILE_MODULES } from "@draftyak/fake-commercial";
import type { Challenge, SignedEnvelope } from "@draftyak/protocol/device-api";
import { Flags } from "@draftyak/protocol/flags";
import { SendSnapshotV1 } from "@draftyak/protocol/snapshot";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { ExtensionHost, ExtensionStartOptions } from "../../src/extensions/registry.ts";
import type { Fixture as Modules } from "../extensions/helpers.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { ApprovedItem } from "./claim-fixture.ts";
import type { ApprovalOptions, PortFixture } from "./claim-port-fixture.ts";

requireLoopbackNetworkGuard();
const { fixture, reachable } = await import("../extensions/helpers.ts");
const { EXTENSION_MODES, startMode, startWith } = await import("../extensions/modes.ts");
const { envelope, issue, native, proposal } = await import("../identity/challenges-fixture.ts");
const { approvalRows, approveOnce, itemRow, resignApproval, setWall } = await import(
	"./claim-fixture.ts"
);
const { allow, approved, attach, attemptOf, claimItem, portFixture, refused } = await import(
	"./claim-port-fixture.ts"
);
const { asking, moduleClock, policyHub } = await import("./extension-sets.ts");
const { revokePinScope } = await import("../../src/authz/scopes.ts");
const { voidNativeOutboxItem } = await import("../../src/outbox/void.ts");

const CLAIMED = { kind: "claimed" },
	STATE = { kind: "refused", reason: "state" },
	POLICY = { kind: "refused", reason: "policy" },
	WINDOW = { kind: "refused", reason: "window" },
	FENCED = { kind: "refused", reason: "fenced" };
const recordOf = ({ f: { target } }: PortFixture, id: string) => {
	const record = target.write((tx) => target.get(tx, id));
	if (!record) throw new Error("DYTEST outbox item missing");
	return record;
};

type Start = (modules: Modules, options: Partial<ExtensionStartOptions>) => Promise<ExtensionHost>;
/** Every hostile module that a hub loads and that has no part in approvals. */
const OTHERS = HOSTILE_MODULES.filter(
	({ claim, outcome }) => claim !== "approval" && outcome !== "refused",
);

describe("the modules that a hub can have", () => {
	let core: PortFixture, modules: Modules;
	beforeAll(async () => {
		core = await portFixture();
		modules = fixture(core.f.native);
	});
	afterEach(() => modules.remove());
	afterAll(() => core.close());
	const none: Start = (own, options) => startMode(own, "free", options);
	const load = async (start: Start) =>
		asking(core, await start(modules, { clock: moduleClock(core) }));

	it.each<[string, Start]>([
		["if it has none", none],
		[
			"beside every hostile one that has no part in approvals",
			// The commercial set's own rules want two approvals, so they have to go.
			(own, options) =>
				startWith(
					own,
					OTHERS.map((variant) => ({ replaces: "fc-rules", ...variant })),
					options,
				),
		],
	])("let an approved item go %s", async (_, start) => {
		const p = await load(start),
			item = await approved(p, "now", "email");
		expect(await claimItem(p, item)).toMatchObject(CLAIMED);
		expect(itemRow(p.f, item.id).state).toBe("SENDING");
	});

	it.each<[string, Start]>([
		["fc-rules", (own, options) => startMode(own, "fake-commercial", options)],
		...HOSTILE_MODULES.filter(({ claim }) => claim === "approval").map(
			(variant): [string, Start] => [
				variant.id,
				(own, options) => startWith(own, [{ ...variant, replaces: "fc-rules" }], options),
			],
		),
	])("stop an approval, and an item approved before they came, by way of %s", async (_, start) => {
		const early = await approved(await load(none), "now", "email");
		modules.remove();
		const p = await load(start),
			{ id } = proposal(p.f);
		expect(await refused(p, () => claimItem(p, early))).toEqual(POLICY);
		await expect(approveOnce(p.f, id)).rejects.toMatchObject({ code: "POLICY_DENIED" });
		expect(approvalRows(p.f, id)).toEqual([]);
		expect(itemRow(p.f, id).state).toBe("PENDING_APPROVAL");
	});
});

describe.each(EXTENSION_MODES)("a policy among the modules of the %s set", (mode) => {
	let p: PortFixture;
	beforeAll(async () => {
		p = await policyHub(mode);
	});
	afterEach(() => {
		p.asked.splice(0);
		p.answer = allow;
	});
	afterAll(() => p.close());

	/** An item that waits for more approvals, as a claim would ask for it. */
	async function waiting(requiredApprovals: number, approvals: number): Promise<ApprovedItem> {
		const { id, binding } = proposal(p.f, { requiredApprovals }),
			{ wall } = p.f.time;
		for (let given = 0; given < approvals; given++) await approveOnce(p.f, id);
		expect(approvalRows(p.f, id)).toHaveLength(approvals);
		return { id, binding, kind: "now", notBefore: wall, deliverBy: wall + 900_000 } as ApprovedItem;
	}

	it.each<[string, unknown, () => Promise<ApprovedItem>]>([
		["nobody has approved the item", STATE, () => waiting(1, 0)],
		["one of two approvals is missing", STATE, () => waiting(2, 1)],
		[
			"the approval was for a time that is over",
			WINDOW,
			async () => {
				const item = await approved(p, "now", "email");
				setWall(p.f, item.deliverBy);
				return item;
			},
		],
		[
			"the approval is used",
			FENCED,
			async () => {
				const item = await approved(p, "now", "email");
				expect(await claimItem(p, item)).toMatchObject(CLAIMED);
				return item;
			},
		],
		[
			"the approval was taken back",
			STATE,
			async () => {
				const item = await approved(p, "now", "email"),
					{ target } = p.f;
				target.write((tx, scope) => voidNativeOutboxItem(target, tx, scope, item.id, "new_reply"));
				return item;
			},
		],
	])("is not even asked if %s", async (_, expected, prepare) => {
		const item = await prepare();
		p.asked.splice(0);
		for (const answer of [
			{ kind: "allow" },
			{ kind: "require", approvals: 0 },
			{ kind: "require", approvals: 1 },
		]) {
			p.answer = () => answer;
			expect(await refused(p, () => claimItem(p, item))).toEqual(expected);
		}
		expect(p.asked).toEqual([]);
	});

	it.each<[string, (item: ApprovedItem, approval: string) => unknown]>([
		[
			"is missing",
			(item) =>
				p.f.native.store.write((tx) =>
					tx.run("DELETE FROM main.approvals WHERE outbox_id=?", [item.id]),
				),
		],
		["is used", (_, id) => resignApproval(p.f, id, { consumed_at: p.f.time.wall })],
		[
			"was taken back",
			(_, id) => resignApproval(p.f, id, { voided_at: p.f.time.wall, void_reason: "policy" }),
		],
	])("can't make up for an approval that %s", async (_, change) => {
		const item = await approved(p, "now", "email");
		change(item, item.approvals[0] as string);
		p.asked.splice(0);
		expect(await refused(p, () => claimItem(p, item))).toEqual(STATE);
		expect(p.asked).toHaveLength(1);
	});

	it("can't make up for an approval from a device that is revoked", async () => {
		const own = await policyHub(mode);
		try {
			const item = await approved(own, "now", "email"),
				{ pins, registry, store } = own.f.native,
				id = native.idOf(own.f.device),
				proof = await pins.verify(native.owner(own.f.native), native.PIN, revokePinScope(id));
			store.write((tx) => registry.revoke(tx, id, { kind: "device", id, proof }));
			own.asked.splice(0);
			expect(await refused(own, () => claimItem(own, item))).toEqual(STATE);
			expect(own.asked).toHaveLength(1);
		} finally {
			await own.close();
		}
	});

	it("can't make up for a wrong PIN, a wrong signature or a used challenge", async () => {
		const { id } = proposal(p.f),
			{ challenges, device } = p.f,
			accept = (challenge: Challenge, signed: SignedEnvelope) =>
				challenges.accept(device.peer, challenge.kind, signed),
			first = issue(p.f, id);
		await expect(accept(first, envelope(p.f, first, "000000"))).rejects.toMatchObject({
			code: "PIN_REFUSED",
		});
		const second = issue(p.f, id),
			{ signature } = envelope(p.f, first);
		await expect(accept(second, { ...envelope(p.f, second), signature })).rejects.toMatchObject({
			code: "SIGNATURE_INVALID",
		});
		expect(p.asked).toEqual([]);
		expect(approvalRows(p.f, id)).toEqual([]);
		const third = issue(p.f, id),
			signed = envelope(p.f, third);
		await accept(third, signed);
		await expect(accept(third, signed)).rejects.toMatchObject({ code: "CHALLENGE_INVALID" });
		expect(p.asked).toHaveLength(1);
		expect(approvalRows(p.f, id)).toHaveLength(1);
	});

	it("is asked anew each time, and an earlier yes is worth nothing", async () => {
		const answers = [allow(), { kind: "deny", reason: "DYTEST reason" }, allow()];
		p.answer = () => answers.shift();
		const item = await approved(p, "now", "email");
		expect(await refused(p, () => claimItem(p, item))).toEqual(POLICY);
		expect(await claimItem(p, item)).toMatchObject(CLAIMED);
		expect(await refused(p, () => claimItem(p, item))).toEqual(FENCED);
		expect(p.asked.map(({ phase }) => phase)).toEqual(["propose", "claim", "claim"]);
	});

	it("can't change the message that goes out", async () => {
		const done: boolean[] = [];
		p.answer = (input) => {
			for (const value of reachable(input)) {
				for (const key of Reflect.ownKeys(value))
					done.push(Reflect.set(value, key, "DYTEST changed"), Reflect.deleteProperty(value, key));
				done.push(Reflect.set(value, "dytest", 1), Reflect.setPrototypeOf(value, null));
			}
			return allow();
		};
		const item = await approved(p, "now", "email"),
			{ snapshot, contentHash } = recordOf(p, item.id);
		expect(await claimItem(p, item)).toMatchObject(CLAIMED);
		expect(p.asked).toHaveLength(2);
		expect(done).toContain(false);
		expect(done).not.toContain(true);
		expect(snapshot.body.text).toBe("DYTEST draft body");
		expect(recordOf(p, item.id)).toMatchObject({ snapshot, contentHash });
		const attempt = attemptOf(p, item.id);
		expect(attempt?.contentHash).toBe(contentHash);
		expect(Buffer.from(attempt?.body ?? []).toString()).toContain("DYTEST draft body");
	});

	it.each(["email", "chat"] as const)(
		"is told exactly what the contract names, as frozen data (%s)",
		async (channel) => {
			const { f } = p,
				/** Gives the draft a second text, and an email also a file. */
				prepare: ApprovalOptions["prepare"] = async (candidate) => {
					const { binding, current, input } = candidate,
						{ rev, content, flags } = current.revision,
						next = f.native.store.write((tx) =>
							f.revisions.appendInTransaction(tx, {
								...binding,
								expectedRev: rev,
								content: { ...content, body: "DYTEST final text" },
								flags,
								author: { kind: "owner", id: native.owner(f.native) },
							}),
						),
						changed = {
							...input,
							expectedRev: next.revision.rev,
							snapshot: {
								...input.snapshot,
								body: { ...input.snapshot.body, text: "DYTEST final text" },
								source: {
									...input.snapshot.source,
									rev: next.revision.rev,
									authors: next.authors,
								},
							},
						};
					return channel === "chat"
						? changed
						: attach(p, { ...candidate, current: next, input: changed }, [
								{
									filename: "DYTEST notes.txt",
									contentType: "text/plain",
									bytes: Buffer.from("DYTEST file text"),
								},
							]);
				},
				item = await approved(p, "at", channel, {
					flags: [{ code: "EXTERNAL_LINK", severity: "ack", detail: "dytest.invalid" }],
					prepare,
				});
			expect(await claimItem(p, item)).toMatchObject(CLAIMED);
			const { snapshot, flags, userId, accountId } = recordOf(p, item.id),
				// The contract's own shapes refuse every member that they don't name.
				message = {
					snapshot: SendSnapshotV1.parse(snapshot),
					flags: Flags.parse(flags),
					userId,
					accountId,
				};
			expect(p.asked).toStrictEqual([
				{ phase: "propose", ...message },
				{ phase: "claim", ...message },
			]);
			for (const value of reachable(...p.asked)) {
				expect([Object.prototype, Array.prototype]).toContain(Object.getPrototypeOf(value));
				expect(Object.isFrozen(value)).toBe(true);
				// What the comparison above can't see, or what would run when it is read.
				const hidden = Reflect.ownKeys(value).filter((key) => {
					const member = Object.getOwnPropertyDescriptor(value, key);
					return !member?.enumerable || !("value" in member) || typeof key === "symbol";
				});
				expect(hidden).toEqual(Array.isArray(value) ? ["length"] : []);
			}
			const told = JSON.stringify(p.asked),
				{ content } = f.revisions.current(item.binding).revision;
			expect(told).toContain("DYTEST final text");
			for (const secret of [
				"DYTEST draft body",
				"DYTEST file text",
				"DYTEST-token",
				"DYTEST-refresh",
				native.idOf(f.device),
				...item.approvals,
				...(content.channel === "email" ? content.attachments.map(({ blobId }) => blobId) : []),
			])
				expect(told).not.toContain(secret);
		},
	);
});
