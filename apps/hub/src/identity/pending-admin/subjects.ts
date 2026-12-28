import { types } from "node:util";
import { ADMIN_KINDS } from "@draftyak/protocol/statements/admin";
import { isPlainFunction, isThenable } from "../../extensions/values.ts";
import type { HubReviewSubject } from "../../kernel/composition.ts";
import { type ChallengeErrorCode, dataCopy, refuse } from "../challenges-support.ts";

export type AdminSubject = Readonly<Record<string, unknown>>;
export interface AdminSubjects {
	/** Registers the one builder of a kind, until the approvals open. */
	registerAdminSubject(kind: string, subject: HubReviewSubject): void;
	/** Ends the registration. */
	seal(): void;
	has(kind: string): boolean;
	/**
	 * Asks the kind's builder what the review shows, and keeps a frozen copy of its answer. Call it
	 * outside a store transaction: a builder may read the store.
	 */
	build(kind: string, ids: readonly string[], device: string): AdminSubject;
}

// The hub reviews and applies these itself.
const HUB_KINDS: ReadonlySet<string> = new Set([
	"plugin.install",
	"plugin.upgrade",
	"account.connect",
	"account.disconnect",
	"account.mode-full",
	"policy.routing-loosen",
	"policy.auto-draft-enable",
	"access.bind-address-add",
	"access.advertised-addresses-set",
	"security.device-capabilities",
	"security.pin-change",
	"tool.secret-set",
	"data.backup",
]);
const KINDS: ReadonlySet<string> = new Set<string>(ADMIN_KINDS);
const REFUSALS = ["NOT_FOUND", "FORBIDDEN", "UNAVAILABLE"] as const satisfies ChallengeErrorCode[];

// A refusal counts by a code that it holds as data; nothing else of a thrown value is read.
function refusalOf(thrown: unknown): (typeof REFUSALS)[number] {
	if (thrown === null || typeof thrown !== "object" || types.isProxy(thrown)) return "UNAVAILABLE";
	const code: unknown = Object.getOwnPropertyDescriptor(thrown, "code")?.value;
	return REFUSALS.find((known) => known === code) ?? "UNAVAILABLE";
}

/** A frozen copy of a module's answer: a record of plain data, and nothing it must be waited for. */
export function moduleData(answer: unknown): AdminSubject {
	// A promise is never waited for, but its rejection is seen here.
	if (isThenable(answer)) return refuse("UNAVAILABLE");
	let copy: unknown;
	try {
		copy = dataCopy(answer);
	} catch {
		return refuse("UNAVAILABLE");
	}
	return copy !== null && typeof copy === "object" && !Array.isArray(copy)
		? (copy as AdminSubject)
		: refuse("UNAVAILABLE");
}

/** What a device is shown before it can approve an operation: one builder for each kind. */
export function createAdminSubjects(): AdminSubjects {
	const builders = new Map<string, HubReviewSubject>();
	let sealed = false;
	return Object.freeze({
		registerAdminSubject(kind: string, subject: HubReviewSubject): void {
			if (sealed) throw new TypeError("Admin subjects are closed");
			if (!KINDS.has(kind) || HUB_KINDS.has(kind))
				throw new TypeError("Admin subject kind refused");
			if (!isPlainFunction(subject)) throw new TypeError("Admin subject builder refused");
			if (builders.has(kind)) throw new TypeError("Admin subject kind already registered");
			builders.set(kind, subject);
		},
		seal(): void {
			sealed = true;
		},
		has: (kind: string): boolean => builders.has(kind),
		build(kind: string, ids: readonly string[], device: string): AdminSubject {
			const subject = builders.get(kind) ?? refuse("KIND_UNAVAILABLE");
			let answer: unknown;
			try {
				answer = Reflect.apply(subject, undefined, [ids, Object.freeze({ device })]);
			} catch (thrown) {
				return refuse(refusalOf(thrown));
			}
			return moduleData(answer);
		},
	});
}
