import { INBOX_RESPONSE_BYTES } from "@draftyak/protocol/inbox-api";
import {
	CONVERSATION_MESSAGES_PATH,
	CONVERSATIONS_PATH,
	isMailPath,
	MAIL_SEARCH_PATH,
	MAIL_SEARCH_REQUEST_BYTES,
	MESSAGE_BODY_PATH,
} from "./mail-paths.ts";
import {
	type buildNativeApiOpenApi,
	copyJson,
	errorResponses,
	type NativeApiOpenApiDocument,
	type NativeApiOpenApiOperation,
	type NativeApiOpenApiSchemas,
	record,
	relocateSchema,
} from "./openapi.ts";

type ParameterName = "accountId" | "conversationId" | "messageId" | "before";
export interface MailOpenApiOperation extends Omit<NativeApiOpenApiOperation, "parameters"> {
	parameters?: ReadonlyArray<{
		name: ParameterName;
		in: "path" | "query";
		required: boolean;
		schema: Record<string, unknown>;
	}>;
}
export interface MailOpenApiDocument extends Omit<NativeApiOpenApiDocument, "paths"> {
	paths: Record<string, Record<string, NativeApiOpenApiOperation | MailOpenApiOperation>>;
}

const CONVERSATION_PAGE = "draftyak.inbox-api.ConversationPage";
const MESSAGE_PAGE = "draftyak.inbox-api.MessagePage";
const MESSAGE_BODY = "draftyak.inbox-api.MessageBody";
const SEARCH_REQUEST = "draftyak.native.MailSearchRequest";
const SEARCH_PAGE = "draftyak.native.MailSearchPage";
const PAGE_CURSOR = "draftyak.inbox-api.PageCursor";
const OPERATIONS = [
	{
		operationId: "pageConversations",
		path: CONVERSATIONS_PATH,
		schemaRef: CONVERSATION_PAGE,
		description: "Conversation page, the newest message first, without trash and spam",
		parameters: [
			{ name: "accountId", in: "query", required: true },
			{ name: "before", in: "query", required: false },
		],
	},
	{
		operationId: "pageMessages",
		path: CONVERSATION_MESSAGES_PATH,
		schemaRef: MESSAGE_PAGE,
		description: "Message page, the newest first, without trash and spam",
		parameters: [
			{ name: "conversationId", in: "path", required: true },
			{ name: "before", in: "query", required: false },
		],
	},
	{
		operationId: "getMessageBody",
		path: MESSAGE_BODY_PATH,
		schemaRef: MESSAGE_BODY,
		description: "Message body and attachment list",
		parameters: [{ name: "messageId", in: "path", required: true }],
	},
	{
		operationId: "searchMail",
		path: MAIL_SEARCH_PATH,
		schemaRef: SEARCH_PAGE,
		description: "Mail that has every word of the query, the newest first, without trash and spam",
		request: { schemaRef: SEARCH_REQUEST, maxBytes: MAIL_SEARCH_REQUEST_BYTES },
	},
] as const;
const REFUSALS = [
	{ status: 400, code: "INVALID_REQUEST" },
	{ status: 403, code: "FORBIDDEN" },
	{ status: 404, code: "NOT_FOUND" },
	{ status: 503, code: "UNAVAILABLE" },
] as const;

function refuse(): never {
	throw new Error("Invalid native API description");
}

function checkedRoutes(routes: readonly unknown[]): void {
	const expected = OPERATIONS.map(({ operationId, path, schemaRef, ...rest }) => ({
		operationId,
		method: "request" in rest ? "POST" : "GET",
		path,
		request: "request" in rest ? rest.request : { schemaRef: null, maxBytes: 0 },
		response: { schemaRef, maxBytes: INBOX_RESPONSE_BYTES },
		errors: REFUSALS,
		security: { nativeOnly: true, capability: "read" },
	}));
	const listed = (values: readonly unknown[]): string =>
		JSON.stringify(values.map((value) => JSON.stringify(copyJson(value))).sort());
	if (listed(routes) !== listed(expected)) refuse();
}

function projected(input: Record<string, unknown>): {
	readonly schemas: Record<string, Record<string, unknown>>;
	readonly id: Record<string, unknown>;
	readonly cursor: Record<string, unknown>;
} {
	const ids = [CONVERSATION_PAGE, MESSAGE_PAGE, MESSAGE_BODY, SEARCH_REQUEST, SEARCH_PAGE];
	if (Object.keys(input).length !== ids.length || ids.some((id) => !Object.hasOwn(input, id)))
		return refuse();
	const page = record(input[CONVERSATION_PAGE]);
	return {
		id: record(copyJson(record(page.properties).accountId)),
		cursor: record(copyJson(record(page.$defs)[PAGE_CURSOR])),
		schemas: Object.fromEntries(
			ids.map((id) => {
				const schema = record(input[id]);
				if (schema.type !== "object") return refuse();
				const root = record(copyJson(schema));
				return [id, record(relocateSchema(schema, root, true, `#/components/schemas/${id}`))];
			}),
		),
	};
}

/** Describes the mail reads and leaves every other route and schema to the given builder. */
export function withMailOperations(
	build: typeof buildNativeApiOpenApi,
	mailSchemas: NativeApiOpenApiSchemas,
): (...input: Parameters<typeof buildNativeApiOpenApi>) => MailOpenApiDocument {
	return (descriptors, ...schemas) => {
		checkedRoutes(descriptors.filter(({ path }) => isMailPath(path)));
		const document = build(
			descriptors.filter(({ path }) => !isMailPath(path)),
			...schemas,
		);
		const mail = projected(record(copyJson(mailSchemas)));
		const paths: MailOpenApiDocument["paths"] = { ...document.paths };
		for (const { operationId, path, schemaRef, description, ...rest } of OPERATIONS) {
			const responses: MailOpenApiOperation["responses"] = {
				"200": {
					description,
					content: {
						"application/json": {
							schema: { $ref: `#/components/schemas/${schemaRef}` },
							"x-draftyak-max-bytes": INBOX_RESPONSE_BYTES,
						},
					},
				},
				...errorResponses(REFUSALS),
			};
			const operation = {
				operationId,
				"x-draftyak-native-only": true,
				"x-draftyak-capability": "read",
				responses,
			} as const;
			paths[path] =
				"request" in rest
					? {
							post: {
								...operation,
								requestBody: {
									required: true,
									content: {
										"application/json": {
											schema: { $ref: `#/components/schemas/${rest.request.schemaRef}` },
											"x-draftyak-max-bytes": rest.request.maxBytes,
										},
									},
								},
							},
						}
					: {
							get: {
								...operation,
								parameters: rest.parameters.map((parameter) => ({
									...parameter,
									schema: record(copyJson(parameter.name === "before" ? mail.cursor : mail.id)),
								})),
							},
						};
		}
		return {
			...document,
			paths,
			components: { schemas: { ...document.components.schemas, ...mail.schemas } },
		};
	};
}
