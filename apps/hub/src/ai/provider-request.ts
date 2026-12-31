import { Buffer } from "node:buffer";
import {
	HOST_DRAFT_IDLE_TIMEOUT_MS,
	HOST_DRAFT_TOTAL_TIMEOUT_MS,
	HostFetchParams,
} from "@draftyak/protocol/host-channel";
import { type CredentialBinding, CredentialVault } from "../credentials/vault.ts";
import { WorkDatabase, type WorkScope } from "../jobs/database.ts";
import type { AiCandidateRequest } from "../plugins/broker/ai/index.ts";
import { DraftProviderError } from "./provider.ts";

const sqlFor = WorkDatabase.prototype.sql;
const describeCredential = CredentialVault.prototype.describeInTransaction;

/** A plugin's own timers can end a call this much before the hub's do. */
const TIMER_SKEW_MS = 1_000;
/** Whether a plugin that failed just now had used up the time of a draft. Both times are monotonic. */
export function draftTimeIsUp(askedAt: number, progressAt: number): boolean {
	const now = performance.now() + TIMER_SKEW_MS;
	return (
		now - askedAt >= HOST_DRAFT_TOTAL_TIMEOUT_MS || now - progressAt >= HOST_DRAFT_IDLE_TIMEOUT_MS
	);
}

/** The stored credential of one provider instance, held to the generation a request goes out with. */
export class RequestCredential {
	readonly vault: CredentialVault;
	readonly reference: string;
	readonly binding: CredentialBinding;
	#generation: number | undefined;
	constructor(vault: CredentialVault, reference: string, instanceId: string, kind: string) {
		if (!vault || typeof reference !== "string" || reference.length > 256)
			throw new DraftProviderError();
		this.vault = vault;
		this.reference = reference;
		this.binding = Object.freeze({ ownerKind: "provider", ownerId: instanceId, kind });
	}
	/** Another request: the generation that the next check finds is the one that counts for it. */
	renew(): void {
		this.#generation = undefined;
	}
	/** Throws once the credential is gone or another one took its place. */
	assertCurrent(database: WorkDatabase, scope: WorkScope): void {
		let generation: number;
		try {
			({ generation } = describeCredential.call(
				this.vault,
				sqlFor.call(database, scope),
				this.reference,
				this.binding,
			));
		} catch {
			throw new DraftProviderError("KEY_REFUSED");
		}
		this.#generation ??= generation;
		if (this.#generation !== generation) throw new DraftProviderError("KEY_REFUSED");
	}
}

/** A host/fetch that asks the hub for nothing but the request itself. */
function plainRequest(raw: unknown): HostFetchParams {
	const params = HostFetchParams.parse(raw);
	if (
		params.saveAs !== undefined ||
		params.sendTicket !== undefined ||
		params.lookupPermit !== undefined
	)
		throw new DraftProviderError();
	return params;
}

/** The one request a draft may make: a POST to the instance's own address, its answer streamed. */
export function draftCandidate(raw: unknown, endpoint: string): AiCandidateRequest {
	const { method, url, headers, body, stream } = plainRequest(raw);
	if (method !== "POST" || url !== endpoint || stream !== true || !body || !("base64" in body))
		throw new DraftProviderError();
	return { method, url, headers, body: Buffer.from(body.base64, "base64url") };
}

/** The one request of a test or a model list: a GET without a body. The broker checks its address. */
export function metadataCandidate(raw: unknown): Omit<AiCandidateRequest, "body"> {
	const { method, url, headers, body } = plainRequest(raw);
	if (method !== "GET" || body !== undefined) throw new DraftProviderError();
	return { method, url, headers };
}
