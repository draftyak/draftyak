import { OutboxItem } from "@draftyak/protocol/entities/outbox";
import {
	INBOX_PAGE_ITEMS,
	INBOX_RESPONSE_BYTES,
	type OutboxPage,
} from "@draftyak/protocol/inbox-api";
import { canonicalize } from "@draftyak/protocol/jcs";
import { Ulid } from "@draftyak/protocol/scalars";
import { NativeAccounts } from "../accounts/records.ts";
import { AuthzError, deviceApiError } from "../authz/errors.ts";
import type { NativeDevicePeer } from "../authz/native-peer.ts";
import { type HubSession, nativeOutboxContext } from "../lifecycle/session.ts";
import { NativeOutboxProposals, type NativeProposalRecord } from "../outbox/propose.ts";
import type { SqlTransaction } from "../store/store.ts";
import {
	ACCOUNT_KEPT,
	type OutboxDraftStores,
	type OwnedOutboxRecord,
	operateNativeOutbox,
	ownedOutboxReader,
} from "./device/outbox-context.ts";
import { OUTBOX_PATH } from "./draft-paths.ts";
import type { NativeDraftApiRoutes } from "./draft-routes.ts";
import { outboxErrorResponse as errorResponse, outboxItemResponse } from "./outbox-policy.ts";
import { NativeOutboxRequestError, parseNativeOutboxRequest } from "./outbox-request.ts";
import type { NativeApiResponse } from "./router.ts";

interface OutboxRead {
	readonly proposals: NativeOutboxProposals;
	readonly tx: SqlTransaction;
	readonly ownerUserId: string;
	readonly accounts: OutboxDraftStores["accounts"];
	readonly owned: (id: string) => OwnedOutboxRecord;
}

const accountGet = NativeAccounts.prototype.getInTransaction;
const get = NativeOutboxProposals.prototype.get;
const PAGE_TARGET = /^\?accountId=([^&]{26})(?:&before=([^&]{26}))?$/;
const PAGE = "SELECT id FROM main.outbox WHERE account_id=? AND id<? ORDER BY id DESC LIMIT ?";
const LISTED = `SELECT 1 FROM main.outbox AS o WHERE o.id=? AND ${ACCOUNT_KEPT}`;
// Sorts after every ULID.
const NEWEST = "~";
const encoder = new TextEncoder();
const isId = (value: string | undefined): value is string => Ulid.safeParse(value).success;

export function itemOf(record: NativeProposalRecord): OutboxItem {
	return OutboxItem.parse({
		id: record.id,
		accountId: record.accountId,
		draftId: record.draftId,
		rev: record.rev,
		proposedBy: { kind: "owner", id: record.userId },
		contentHash: record.contentHash,
		flagsHash: record.flagsHash,
		notBefore: record.notBefore,
		deliverBy: record.deliverBy,
		requiredApprovals: record.requiredApprovals,
		createdAt: record.createdAt,
		updatedAt: record.updatedAt,
		state: record.state,
		stateReason: record.stateReason,
	});
}

function pageResponse(value: OutboxPage | undefined): NativeApiResponse {
	if (value === undefined) return errorResponse("NOT_FOUND");
	const body = encoder.encode(canonicalize(value));
	return body.byteLength > INBOX_RESPONSE_BYTES
		? errorResponse("UNAVAILABLE")
		: Object.freeze({ status: 200, body });
}

/** The owner's send proposals as data. No route here proposes, approves, cancels or sends. */
export function createNativeOutboxApiRoutes(session: HubSession): NativeDraftApiRoutes {
	function read<T>(peer: NativeDevicePeer, work: (operation: OutboxRead) => T): T {
		return operateNativeOutbox(
			nativeOutboxContext(session),
			peer,
			"read",
			(proposals, tx, grant, _scope, { accounts }) => {
				if (grant.userId !== grant.ownerUserId) throw new AuthzError("PRINCIPAL_REFUSED");
				return work({
					proposals,
					tx,
					ownerUserId: grant.ownerUserId,
					accounts,
					owned: ownedOutboxReader(session, proposals, tx, grant),
				});
			},
		);
	}
	function page(peer: NativeDevicePeer, accountId: string, before = NEWEST): NativeApiResponse {
		return pageResponse(
			read(peer, ({ tx, ownerUserId, accounts, owned }): OutboxPage | undefined => {
				if (accountGet.call(accounts, tx, ownerUserId, accountId) === undefined) return undefined;
				const ids = tx.all<{ id: string }>(PAGE, [accountId, before, INBOX_PAGE_ITEMS + 1]);
				const items = ids.slice(0, INBOX_PAGE_ITEMS).map(({ id }) => {
					const { record } = owned(id);
					if (record.accountId !== accountId) throw new AuthzError("UNAVAILABLE");
					return itemOf(record);
				});
				const more = ids.length > INBOX_PAGE_ITEMS;
				return { accountId, items, nextBefore: more ? (items.at(-1)?.id ?? null) : null };
			}),
		);
	}
	function item(peer: NativeDevicePeer, id: string): NativeApiResponse {
		const found = read(peer, ({ proposals, tx, ownerUserId, owned }) =>
			// Authenticated first, so that an altered row is never taken for another owner's.
			get.call(proposals, tx, id)?.userId === ownerUserId && tx.get(LISTED, [id]) !== undefined
				? itemOf(owned(id).record)
				: undefined,
		);
		return outboxItemResponse(id, found);
	}
	return Object.freeze({
		dispatch(
			peer: NativeDevicePeer,
			method: string,
			path: string,
			body: Uint8Array | undefined,
		): NativeApiResponse | undefined {
			if (typeof method !== "string" || typeof path !== "string")
				return errorResponse("INVALID_REQUEST");
			if (!path.startsWith(OUTBOX_PATH)) return undefined;
			try {
				const [, accountId, before] = PAGE_TARGET.exec(path.slice(OUTBOX_PATH.length)) ?? [];
				if (accountId !== undefined)
					return method === "GET" &&
						body === undefined &&
						isId(accountId) &&
						(before === undefined || isId(before))
						? page(peer, accountId, before)
						: errorResponse("INVALID_REQUEST");
				const id = parseNativeOutboxRequest(method, path, body);
				return id === undefined ? undefined : item(peer, id);
			} catch (error) {
				if (error instanceof NativeOutboxRequestError) return errorResponse(error.code);
				return errorResponse(deviceApiError(error) === "FORBIDDEN" ? "FORBIDDEN" : "UNAVAILABLE");
			}
		},
	});
}
