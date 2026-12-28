import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { nativeBackupRecovery } from "../../src/lifecycle/session.ts";
import { formatRecoveryCode, generateRecoveryCode } from "../../src/recovery/recovery-code.ts";
import { FakeClock, settle } from "../kernel/fake-clock.ts";
import { type DeviceHub, deviceHub, type PairedDevice, PIN, refusal } from "./fixture.ts";

// The pairing windows keep the clocks they find when they are loaded; the hub itself gets another.
const shift = vi.hoisted(() => {
	const at = { wall: 0, mono: 0 };
	const wall = Date.now.bind(Date);
	const mono = performance.now.bind(performance);
	Date.now = () => wall() + at.wall;
	performance.now = () => mono() + at.mono;
	return at;
});
const LIMIT = 300_000;
const CLOCKS = ["wall", "mono"] as const;

describe("the age of a compared code", { concurrent: false }, () => {
	let hub: DeviceHub;
	const clock = new FakeClock(Date.now());
	const atHub = ({ id, sas }: PairedDevice) =>
		hub.authority.confirmation.confirmFromCli({ device: id, sas, pin: PIN });
	beforeAll(async () => {
		hub = await deviceHub({ clock });
	});
	afterAll(async () => {
		await hub.close();
	});

	it("still confirms a device shortly before five minutes are over", async () => {
		const early = await hub.pair();
		shift.wall += LIMIT - 30_000;
		shift.mono += LIMIT - 30_000;
		await atHub(early);
		expect(hub.held(early)).toEqual(["read", "draft"]);
	});

	it.each([
		["wall", LIMIT],
		["mono", LIMIT],
		["wall", -1_000],
	] as const)(
		"shows and confirms nothing once the %s clock alone has moved by %i ms",
		async (moved, by) => {
			const { confirmation } = hub.authority;
			const { peer } = hub.owner.device;
			const late = await hub.pair();
			const { operation, envelope } = hub.sign(hub.owner, late);
			expect(confirmation.pending(late.id).sas).toBe(late.sas);
			shift[moved] += by;
			expect(await refusal(() => confirmation.pending(late.id))).toBe("CANDIDATE_NOT_PENDING");
			expect(await refusal(() => atHub(late))).toBe("CANDIDATE_NOT_PENDING");
			expect(await refusal(() => hub.approvals.review(peer, operation))).toBe("NOT_FOUND");
			expect(await refusal(() => hub.approvals.accept(peer, "pair-confirm.v1", envelope))).toBe(
				"NOT_FOUND",
			);
			expect(hub.held(late)).toEqual([]);
		},
	);

	it.each(CLOCKS)(
		"confirms nothing when the %s clock runs out during the PIN check",
		async (old) => {
			const late = await hub.pair();
			const answer = refusal(() => atHub(late));
			shift[old] += LIMIT;
			expect(await answer).toBe("CANDIDATE_NOT_PENDING");
			const other = await hub.pair();
			const { envelope } = hub.sign(hub.owner, other);
			const accepted = refusal(() =>
				hub.approvals.accept(hub.owner.device.peer, "pair-confirm.v1", envelope),
			);
			shift[old] += LIMIT;
			expect(await accepted).toBe("NOT_FOUND");
			expect([hub.held(late), hub.held(other)]).toEqual([[], []]);
		},
	);

	it("makes a device the new approver only while its code is fresh", async () => {
		const { recovery, revocation } = hub.authority;
		const bytes = generateRecoveryCode();
		await nativeBackupRecovery(hub.session).enroll(bytes);
		const code = formatRecoveryCode(bytes);
		await recovery.start(code);
		while (recovery.statusFromCli()?.state === "waiting") {
			clock.advance(15_000);
			await settle(1);
		}
		const complete = ({ id, sas }: PairedDevice) => recovery.complete({ code, device: id, sas });
		for (const old of CLOCKS) {
			const late = await hub.pair();
			shift[old] += LIMIT;
			expect(await refusal(() => complete(late))).toBe("CANDIDATE_NOT_PENDING");
			expect(hub.held(late)).toEqual([]);
		}
		const fresh = await hub.pair();
		revocation.revokeFromCli(hub.owner.id);
		await complete(fresh);
		expect(hub.held(fresh)).toContain("approve");
	});
});
