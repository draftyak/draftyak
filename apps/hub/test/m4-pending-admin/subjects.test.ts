import { ADMIN_KINDS } from "@draftyak/protocol/statements/admin";
import { expect, it, vi } from "vitest";
import { createAdminSubjects } from "../../src/identity/pending-admin/subjects.ts";

const KIND = "ai.credential-disconnect";
const DEVICE = "01JAZ3W3B6Q8M2V0G5T9K4X7RH";
const subject = () => ({ shown: true });

it("takes one builder for each kind that the hub doesn't review itself", () => {
	const subjects = createAdminSubjects();
	const refused: string[] = [];
	for (const kind of ADMIN_KINDS) {
		try {
			subjects.registerAdminSubject(kind, subject);
		} catch (error) {
			expect(error).toEqual(new TypeError("Admin subject kind refused"));
			refused.push(kind);
		}
		expect(subjects.has(kind)).toBe(!refused.includes(kind));
	}
	expect(refused).toEqual([
		"plugin.install",
		"plugin.upgrade",
		"account.connect",
		"account.disconnect",
		"account.mode-full",
		"policy.routing-loosen",
		"policy.auto-draft-enable",
		"tool.secret-set",
		"access.bind-address-add",
		"access.advertised-addresses-set",
		"security.device-capabilities",
		"security.pin-change",
		"data.backup",
	]);
	const other = vi.fn(subject);
	expect(() => subjects.registerAdminSubject(KIND, other)).toThrow(
		new TypeError("Admin subject kind already registered"),
	);
	expect(subjects.build(KIND, [], DEVICE)).toEqual({ shown: true });
	expect(other).not.toHaveBeenCalled();
});

it("refuses a kind it doesn't know and anything but a plain function", () => {
	const subjects = createAdminSubjects();
	for (const kind of ["pair-confirm", "admin.v1", "account.unknown", "constructor", "", undefined])
		expect(() => subjects.registerAdminSubject(kind as string, subject), String(kind)).toThrow(
			new TypeError("Admin subject kind refused"),
		);
	for (const builder of [undefined, null, {}, "subject", new Proxy(subject, {})])
		expect(() => subjects.registerAdminSubject(KIND, builder as never)).toThrow(
			new TypeError("Admin subject builder refused"),
		);
	expect(subjects.has(KIND)).toBe(false);
	expect(() => subjects.build(KIND, [], DEVICE)).toThrow("KIND_UNAVAILABLE");
});

it("takes no builder once it is sealed", () => {
	const subjects = createAdminSubjects();
	subjects.registerAdminSubject(KIND, subject);
	subjects.seal();
	expect(() => subjects.registerAdminSubject("data.export", subject)).toThrow(
		new TypeError("Admin subjects are closed"),
	);
	expect([subjects.has(KIND), subjects.has("data.export")]).toEqual([true, false]);
});

it("hands a builder the ids and the asking device, and keeps a frozen copy of its answer", () => {
	const subjects = createAdminSubjects();
	const ids = Object.freeze([DEVICE]);
	const answer = { shown: { list: [1, "two", null, true] } };
	const builder = vi.fn(() => answer);
	subjects.registerAdminSubject(KIND, builder);
	const built = subjects.build(KIND, ids, DEVICE);
	expect(builder.mock.calls).toEqual([[ids, { device: DEVICE }]]);
	const [, asked] = builder.mock.calls[0] as unknown as [unknown, object];
	expect(Object.isFrozen(asked)).toBe(true);
	answer.shown.list.push("later");
	expect(built).toEqual({ shown: { list: [1, "two", null, true] } });
	const { shown } = built as typeof answer;
	expect([built, shown, shown.list].every(Object.isFrozen)).toBe(true);
});
