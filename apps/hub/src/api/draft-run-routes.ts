import { boundedText } from "@draftyak/content";
import { canonicalize, parseStrict } from "@draftyak/protocol/jcs";
import { Ulid } from "@draftyak/protocol/scalars";
import type { DraftAsk, DraftingService } from "../ai/drafting-service.ts";
import { deviceApiError } from "../authz/errors.ts";
import type { NativeDevicePeer } from "../authz/native-peer.ts";
import { normalizeDraftBody } from "../drafts/normalize.ts";
import { draftRecord } from "../drafts/revisions.ts";
import { integer } from "../jobs/values.ts";
import {
	DRAFT_ASK_MAX_BYTES,
	DRAFT_INSTRUCTION_MAX_BYTES,
	DRAFT_RUN_MAX_BYTES,
	DRAFT_RUNS_PATH,
	draftRunTarget,
	isDraftRunPath,
} from "./draft-run-paths.ts";
import { outboxErrorResponse as errorResponse } from "./outbox-policy.ts";
import type { NativeApiResponse } from "./router.ts";
import { captureRequestBytes } from "./settings.ts";

export interface NativeDraftRunApiRoutes {
	/**
	 * Undefined for any other path. The answer to an ask waits for a provider; `assertCurrent` throws
	 * once the request's time is up, so that no run starts after its caller was told that it failed.
	 */
	dispatch(
		peer: NativeDevicePeer,
		method: string,
		path: string,
		body: Uint8Array | undefined,
		assertCurrent?: () => void,
	): Promise<NativeApiResponse> | undefined;
}

const encoder = new TextEncoder();

function response(value: object | string | undefined): NativeApiResponse {
	if (value === undefined) return errorResponse("NOT_FOUND");
	if (typeof value === "string") return errorResponse(value);
	const body = encoder.encode(canonicalize(value));
	return body.byteLength > DRAFT_RUN_MAX_BYTES
		? errorResponse("UNAVAILABLE")
		: Object.freeze({ status: 200, body });
}

function askRequest(body: unknown): DraftAsk | undefined {
	try {
		const parsed = parseStrict(captureRequestBytes(body, DRAFT_ASK_MAX_BYTES));
		const { draftId, expectedRev, instruction, routingRevision } = draftRecord(parsed, [
			"draftId",
			"expectedRev",
			"instruction",
			"routingRevision",
		]);
		const text = normalizeDraftBody(instruction as string);
		boundedText(text, DRAFT_INSTRUCTION_MAX_BYTES);
		return {
			draftId: Ulid.parse(draftId),
			expectedRev: integer(expectedRev, 1),
			instruction: text,
			routingRevision: routingRevision === null ? null : integer(routingRevision),
		};
	} catch {
		return undefined;
	}
}

/** The owner asks for a draft, watches the run and stops it. Without the service all three refuse. */
export function createNativeDraftRunApiRoutes(
	service?: Pick<DraftingService, "ask" | "read" | "stop">,
): NativeDraftRunApiRoutes {
	async function route(
		peer: NativeDevicePeer,
		method: string,
		path: string,
		body: Uint8Array | undefined,
		assertCurrent: (() => void) | undefined,
	): Promise<NativeApiResponse> {
		if (path === DRAFT_RUNS_PATH) {
			const asked = method === "POST" ? askRequest(body) : undefined;
			if (asked === undefined) return errorResponse("INVALID_REQUEST");
			if (service === undefined) return errorResponse("UNAVAILABLE");
			return response(await service.ask(peer, asked, "owner-draft", assertCurrent));
		}
		const target = draftRunTarget(path);
		if (
			target === undefined ||
			!Ulid.safeParse(target.runId).success ||
			method !== (target.stop ? "POST" : "GET") ||
			body !== undefined
		)
			return errorResponse("INVALID_REQUEST");
		if (service === undefined) return errorResponse("UNAVAILABLE");
		return response(
			target.stop ? await service.stop(peer, target.runId) : service.read(peer, target.runId),
		);
	}
	return Object.freeze({
		dispatch(
			peer: NativeDevicePeer,
			method: string,
			path: string,
			body: Uint8Array | undefined,
			assertCurrent?: () => void,
		): Promise<NativeApiResponse> | undefined {
			if (typeof method !== "string" || typeof path !== "string" || !isDraftRunPath(path))
				return undefined;
			return route(peer, method, path, body, assertCurrent).catch((error: unknown) =>
				errorResponse(deviceApiError(error) === "FORBIDDEN" ? "FORBIDDEN" : "UNAVAILABLE"),
			);
		},
	});
}
