import { jcsSha256 } from "@draftyak/protocol/hash";
import { afterEach, describe, expect, it } from "vitest";
import type {
	ApprovalOperation,
	ApprovalTarget,
} from "../../src/identity/pending-admin/approvals.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { Refusal } from "./fixture.ts";
import type { ServiceFixture } from "./service-fixture.ts";

requireLoopbackNetworkGuard();
const { envelope, refusalOf, refused, row } = await import("./fixture.ts");
const { native, serviceFixture } = await import("./service-fixture.ts");
const { Authorizer } = await import("../../src/authz/authorizer.ts");
const { adminOperationPinScope, delegatedAdminApproval } = await import(
	"../../src/identity/challenges-admin.ts"
);
const { createAdminApprovals } = await import("../../src/identity/pending-admin/approvals.ts");
const { createPendingAdminRecords } = await import("../../src/identity/pending-admin/records.ts");
const { WorkDatabase } = await import("../../src/jobs/database.ts");
const { newId } = await import("../../src/kernel/ids.ts");

const KIND = "account.disconnect";
const TTL = 120_000;
const STALE = refused("STALE");
const SUBJECT = {
	account: newId(),
	alias: "dytest-kestrel",
	createdAt: 1,
	channel: "email",
	address: "dytest-kestrel@example.invalid",
} as const;

const closing: Array<() => unknown> = [];
afterEach(async () => {
	for (const close of closing.splice(0).reverse()) await close();
});

/** What the next reading of the target finds, and how many there were. */
interface Now {
	subject: ApprovalTarget["subject"];
	version: number;
	reads: number;
}
/** One change that waits for its approval. Each `accept` answers a challenge of its own. */
async function change(
	operation: Pick<ApprovalOperation, "refs" | "pinScope">,
	target: (f: ServiceFixture, now: Now) => Pick<ApprovalTarget, "apply" | "prepare">,
) {
	const f = await serviceFixture();
	const { session, clock, time, device } = f;
	const authorizer = new Authorizer(session.devices);
	const parts = { store: session.store, masterKey: f.key, authorizer, clock };
	const records = createPendingAdminRecords(parts);
	const approvals = createAdminApprovals({ session, authorizer, records, clock });
	closing.push(f.close, records.lock, approvals.lock);
	const database = new WorkDatabase(session.store);
	const now: Now = { subject: SUBJECT, version: 1, reads: 0 };
	const id = newId(time.wall);
	const digest = jcsSha256(SUBJECT);
	const opened = { id, kind: KIND, digest, version: 1, expiresAt: time.wall + TTL } as const;
	const read = (): ApprovalTarget => {
		now.reads++;
		return {
			subject: now.subject,
			version: now.version,
			write: (work) => database.write((scope) => work(scope, database.sql(scope))),
			...target(f, now),
		};
	};
	records.open(device.peer, { kind: KIND, ids: [SUBJECT.account] }, () =>
		approvals.add({ ...opened, ...operation, target: read }, SUBJECT),
	);
	const approval = delegatedAdminApproval(records, id) ?? expect.unreachable();
	const accept = () => {
		const signed = envelope(approval.issue(device.peer), device);
		return approval.accept(device.peer, signed, () => undefined);
	};
	const expectNothingSaved = (): void => {
		expect(row(f, id)?.consumed_at).toBeNull();
		expect(f.auditLog()).not.toContain(".approved");
	};
	return { f, id, now, accept, expectNothingSaved };
}

describe("the PIN of an approved change", () => {
	it("is used up for this operation and kind before the change is made", async () => {
		let made = 0;
		const { f, id, accept } = await change({ refs: {} }, ({ session }) => ({
			apply(_scope, sql, { owner, statement: { op, nonce } }, pin) {
				const scope = adminOperationPinScope(op, nonce, KIND);
				expect(() => session.pins.consume(sql, pin, owner, scope)).toThrow("PIN_REQUIRED");
				made++;
			},
		}));
		expect(await accept()).toEqual({ kind: "admin.v1", id });
		expect(made).toBe(1);
		expect(row(f, id)?.consumed_at).toBe(f.time.wall);
	});

	it("is left to a change with a scope of its own, which has to use it up", async () => {
		const [pinScope, other] = ["test.one-change:1", "test.one-change:2"];
		type Use = (consume: (scope: string) => void, general: string) => void;
		let use: Use | undefined;
		const { f, id, accept, expectNothingSaved } = await change(
			{ refs: {}, pinScope },
			({ session }) => ({
				apply(_scope, sql, { owner, statement: { op, nonce } }, pin) {
					const consume = (scope: string) => session.pins.consume(sql, pin, owner, scope);
					use?.(consume, adminOperationPinScope(op, nonce, KIND));
				},
			}),
		);
		const goesOn: Use = (consume) => {
			try {
				consume(other);
			} catch {
				/* As if the PIN had counted. */
			}
		};
		const wrong: readonly (readonly [Use, string])[] = [
			[() => undefined, "UNAVAILABLE"],
			[goesOn, "UNAVAILABLE"],
			[(consume) => consume(other), "PIN_REFUSED"],
			[(consume, general) => consume(general), "PIN_REFUSED"],
		];
		for (const [attempt, code] of wrong) {
			use = attempt;
			expect(await refusalOf(accept())).toMatchObject({ code });
			expectNothingSaved();
		}
		use = (consume) => consume(pinScope);
		expect(await accept()).toEqual({ kind: "admin.v1", id });
		expect(row(f, id)?.consumed_at).toBe(f.time.wall);
	});
});

describe("the audit row of an approved change", () => {
	it("names the operation and what the change is about", async () => {
		const { account } = SUBJECT;
		const { f, id, accept } = await change({ refs: { account } }, () => ({ apply() {} }));
		await accept();
		const approved = f
			.auditLog()
			.split("\n")
			.filter((line) => line.includes(".approved"));
		expect(approved).toHaveLength(1);
		expect(JSON.parse(approved[0] ?? "")).toMatchObject({
			action: "admin.account_disconnect.approved",
			actor: { kind: "device", id: native.idOf(f.device) },
			refs: { account, operation: id },
		});
	});

	it("is left to a change that writes the one row itself", async () => {
		const { f, id, accept } = await change({}, ({ session, time }) => ({
			apply(_scope, sql, { deviceId, statement: { op } }) {
				session.audit.append(sql, {
					id: newId(time.wall),
					at: time.wall,
					action: "account.test_change",
					actor: { kind: "device", id: deviceId },
					refs: { operation: op },
				});
			},
		}));
		expect(await accept()).toEqual({ kind: "admin.v1", id });
		const log = f.auditLog();
		expect(log.match(/"account\.test_change"/g)).toHaveLength(1);
		expect(log).not.toContain(".approved");
	});
});

describe("a change that takes time to prepare", () => {
	it("is made as it was read after that", async () => {
		const steps: string[] = [];
		const { now, accept } = await change({ refs: {} }, (_f, { reads }) => ({
			async prepare() {
				steps.push(`prepared ${reads}`);
			},
			apply: () => void steps.push(`made ${reads}`),
		}));
		await accept();
		expect(steps).toEqual([`prepared ${now.reads - 1}`, `made ${now.reads}`]);
	});

	it.each<[string, (f: ServiceFixture, now: Now) => void, Refusal, number]>([
		["the target changed", (_f, now) => void now.version++, STALE, 1],
		[
			"another one took its place",
			(_f, now) => {
				now.subject = { ...SUBJECT, alias: "dytest-osprey" };
			},
			STALE,
			1,
		],
		[
			"its time was up",
			({ time }) => {
				time.wall += TTL + 1;
			},
			refused("CHALLENGE_INVALID"),
			0,
		],
		[
			"the device was revoked",
			({ session, device }) =>
				session.store.write((tx) => {
					session.devices.revoke(tx, native.idOf(device), { kind: "cli" });
				}),
			refused("DEVICE_REFUSED", "FORBIDDEN"),
			0,
		],
	])("isn't made when meanwhile %s", async (_name, happen, expected, reads) => {
		let before = 0;
		let made = false;
		const { now, accept, expectNothingSaved } = await change({ refs: {} }, (f, now) => ({
			async prepare() {
				before = now.reads;
				happen(f, now);
			},
			apply() {
				made = true;
			},
		}));
		expect(await refusalOf(accept())).toEqual(expected);
		expect(now.reads - before).toBe(reads);
		expect(made).toBe(false);
		expectNothingSaved();
	});
});
