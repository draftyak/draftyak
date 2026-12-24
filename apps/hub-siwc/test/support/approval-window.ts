import { jcsSha256 } from "@draftyak/protocol/hash";
import type { DeviceFacts } from "../../../hub/src/index.ts";
import type { NativeFixture } from "../../../hub/test/authz/native-fixture.ts";
import type { SiwcSubjectBuilder } from "../../src/connect-subject.ts";
import type { SiwcApproval } from "../../src/registration.ts";
import { type DeviceCaller, peerOf, ulid } from "./sign-in-harness.ts";

// A double of the hub's pending operations, which don't take the sign-in's kinds yet: admin_open
// checks the device's right to the kind, asks the kind's subject builder and keeps the record with
// its digest. The PIN and the approval's signature are the hub's part. Test support only.

export interface PendingOp {
	readonly id: string;
	readonly kind: string;
	readonly ids: readonly string[];
	readonly requestedBy: string;
	readonly subject: SiwcApproval["subject"];
	/** The SHA-256 of the subject's JCS, which the approver's statement signs. */
	readonly digest: string;
}

export class ApprovalWindow {
	readonly records: PendingOp[] = [];
	readonly #subjects = new Map<string, SiwcSubjectBuilder<object>>();
	readonly #f: NativeFixture;
	constructor(f: NativeFixture) {
		this.#f = f;
	}
	registerAdminSubject(kind: string, subject: SiwcSubjectBuilder<object>): void {
		this.#subjects.set(kind, subject);
	}
	open(caller: DeviceCaller, kind: string, ids: readonly string[]): PendingOp {
		const { store, authorizer } = this.#f;
		const { deviceId } = store.read((db) =>
			authorizer.requirePeerKind(db, peerOf(this.#f, caller), kind),
		);
		const subject = this.#subjects.get(kind)?.(ids, { device: deviceId });
		if (subject === undefined) throw new Error("DYTEST: no subject for the kind");
		const op = Object.freeze({
			id: ulid(),
			kind,
			ids,
			requestedBy: deviceId,
			subject: subject as SiwcApproval["subject"],
			digest: jcsSha256(subject),
		});
		this.records.push(op);
		return op;
	}
	/** The code an open was refused with, or undefined when it kept a record. */
	refusal(caller: DeviceCaller, kind: string, ids: readonly string[]): unknown {
		try {
			this.open(caller, kind, ids);
			return undefined;
		} catch (error) {
			return (error as { code?: unknown }).code;
		}
	}
}

/** The registry's current facts of a device, as the hub gives them to the sign-in's window. */
export const deviceFacts =
	(f: NativeFixture) =>
	(id: string): DeviceFacts | undefined =>
		f.store.read((db) => f.registry.facts(db, id));
