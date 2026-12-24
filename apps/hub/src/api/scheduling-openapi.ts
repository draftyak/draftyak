import {
	OUTBOX_CANCEL_PATH,
	SCHEDULED_PAGE_MAX_BYTES,
	SCHEDULED_SENDS_PATH,
	SCHEDULING_MAX_BYTES,
	SCHEDULING_NOTICE_PATH,
} from "./scheduling-paths.ts";

const NOTICE = "draftyak.native.SchedulingNotice";
const PAGE = "draftyak.native.ScheduledSendPage";
const CANCEL = "draftyak.native.OutboxCancelResult";
export const SCHEDULING_SCHEMA_IDS: readonly string[] = Object.freeze([NOTICE, PAGE, CANCEL]);

const invalid = { status: 400, code: "INVALID_REQUEST" };
const forbidden = { status: 403, code: "FORBIDDEN" };
const notFound = { status: 404, code: "NOT_FOUND" };
const unavailable = { status: 503, code: "UNAVAILABLE" };

export interface DescribedOperation {
	readonly route: Readonly<Record<string, unknown>>;
	readonly description: string;
	readonly parameter?: Readonly<{
		name: "outboxId" | "afterId" | "instanceId";
		in: "path" | "query";
	}>;
}

function described(
	operationId: string,
	method: "GET" | "PUT" | "POST",
	path: string,
	schemaRef: string,
	capability: "read" | "draft" | "admin",
	description: string,
	parameter?: DescribedOperation["parameter"],
): readonly [string, DescribedOperation] {
	return [
		operationId,
		{
			route: {
				operationId,
				method,
				path,
				request: { schemaRef: null, maxBytes: 0 },
				response: {
					schemaRef,
					maxBytes: schemaRef === PAGE ? SCHEDULED_PAGE_MAX_BYTES : SCHEDULING_MAX_BYTES,
				},
				errors:
					schemaRef === CANCEL
						? [invalid, forbidden, notFound, unavailable]
						: [invalid, forbidden, unavailable],
				security: { nativeOnly: true, capability },
			},
			description,
			...(parameter === undefined ? {} : { parameter }),
		},
	];
}

/** The scheduling operations as documented; a route that differs from its entry is refused. */
export const SCHEDULING_OPERATIONS: ReadonlyMap<string, DescribedOperation> = new Map([
	described(
		"getSchedulingNotice",
		"GET",
		SCHEDULING_NOTICE_PATH,
		NOTICE,
		"read",
		"Scheduling notice",
	),
	described(
		"acknowledgeSchedulingNotice",
		"PUT",
		SCHEDULING_NOTICE_PATH,
		NOTICE,
		"admin",
		"Scheduling notice",
	),
	described("pageScheduledSends", "GET", SCHEDULED_SENDS_PATH, PAGE, "read", "Scheduled sends", {
		name: "afterId",
		in: "query",
	}),
	described(
		"cancelOutboxItem",
		"POST",
		OUTBOX_CANCEL_PATH,
		CANCEL,
		"draft",
		"Cancellation result",
		{
			name: "outboxId",
			in: "path",
		},
	),
]);
