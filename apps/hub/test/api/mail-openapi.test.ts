import { describe, expect, it } from "vitest";
import { withMailOperations } from "../../src/api/mail-openapi.ts";
import type {
	NativeApiOpenApiDescriptor,
	NativeApiOpenApiDocument,
	NativeApiOpenApiSchemas,
} from "../../src/api/openapi.ts";

const ref = (name: string): string => `draftyak.inbox-api.${name}`;
const route = (operationId: string, path: string, answer: string): NativeApiOpenApiDescriptor => ({
	operationId,
	method: "GET",
	path,
	request: { schemaRef: null, maxBytes: 0 },
	response: { schemaRef: ref(answer), maxBytes: 1_048_576 },
	errors: [
		{ status: 400, code: "INVALID_REQUEST" },
		{ status: 403, code: "FORBIDDEN" },
		{ status: 404, code: "NOT_FOUND" },
		{ status: 503, code: "UNAVAILABLE" },
	],
	security: { nativeOnly: true, capability: "read" },
});
const conversations = route("pageConversations", "/api/v1/conversations", "ConversationPage");
const messages = route(
	"pageMessages",
	"/api/v1/conversations/{conversationId}/messages",
	"MessagePage",
);
const body = route("getMessageBody", "/api/v1/messages/{messageId}/body", "MessageBody");
const native = (name: string): string => `draftyak.native.${name}`;
const search: NativeApiOpenApiDescriptor = {
	...body,
	operationId: "searchMail",
	method: "POST",
	path: "/api/v1/search",
	request: { schemaRef: native("MailSearchRequest"), maxBytes: 4096 },
	response: { schemaRef: native("MailSearchPage"), maxBytes: 1_048_576 },
};
const settings = { ...body, operationId: "getOwnerSettings", path: "/api/v1/settings" };
const id = { type: "string", minLength: 26, maxLength: 26 };
const cursor = { type: "string", pattern: "^x$" };
const schemas: NativeApiOpenApiSchemas = {
	[ref("ConversationPage")]: {
		$schema: "https://json-schema.org/draft/2020-12/schema",
		type: "object",
		properties: { accountId: id, nextBefore: { $ref: `#/$defs/${ref("PageCursor")}` } },
		$defs: { [ref("PageCursor")]: cursor },
	},
	[ref("MessagePage")]: { type: "object" },
	[ref("MessageBody")]: { type: "object" },
	[native("MailSearchRequest")]: { type: "object" },
	[native("MailSearchPage")]: { type: "object" },
};
const other: NativeApiOpenApiDocument = {
	openapi: "3.1.0",
	jsonSchemaDialect: "https://json-schema.org/draft/2020-12/schema",
	info: { title: "DYTEST", version: "1" },
	paths: { "/api/v1/settings": {} },
	components: { schemas: { "DYTEST.Settings": { type: "object" } } },
};
function describeRoutes(
	routes: readonly NativeApiOpenApiDescriptor[],
	input: NativeApiOpenApiSchemas = schemas,
) {
	const given: unknown[] = [];
	const build = withMailOperations((...values) => {
		given.push(values);
		return other;
	}, input);
	return { given, document: build(routes, { DYTEST: 1 }, { DYTEST: {} }) };
}

describe("mail reads in the API document", () => {
	it("adds the four operations and passes everything else on", () => {
		const drafts = { ...messages, path: "/api/v1/conversations/{conversationId}/drafts" };
		const { given, document } = describeRoutes([
			messages,
			search,
			settings,
			body,
			drafts,
			conversations,
		]);
		expect(given).toEqual([[[settings, drafts], { DYTEST: 1 }, { DYTEST: {} }]]);
		expect(Object.keys(document.paths)).toEqual([
			"/api/v1/settings",
			conversations.path,
			messages.path,
			body.path,
			search.path,
		]);
		expect(document.paths[search.path]).toEqual({
			post: {
				operationId: "searchMail",
				"x-draftyak-native-only": true,
				"x-draftyak-capability": "read",
				requestBody: {
					required: true,
					content: {
						"application/json": {
							schema: { $ref: `#/components/schemas/${native("MailSearchRequest")}` },
							"x-draftyak-max-bytes": 4096,
						},
					},
				},
				responses: expect.objectContaining({
					"200": {
						description: expect.any(String),
						content: {
							"application/json": {
								schema: { $ref: `#/components/schemas/${native("MailSearchPage")}` },
								"x-draftyak-max-bytes": 1_048_576,
							},
						},
					},
				}),
			},
		});
		const operations = [conversations, messages, body].map(({ path }) => document.paths[path]?.get);
		expect(
			operations.map((operation) =>
				operation?.parameters?.map(({ name, in: place, required, schema }) => [
					name,
					place,
					required,
					schema,
				]),
			),
		).toEqual([
			[
				["accountId", "query", true, id],
				["before", "query", false, cursor],
			],
			[
				["conversationId", "path", true, id],
				["before", "query", false, cursor],
			],
			[["messageId", "path", true, id]],
		]);
		for (const [index, { operationId, response }] of [conversations, messages, body].entries()) {
			expect(operations[index]).toMatchObject({
				operationId,
				"x-draftyak-native-only": true,
				"x-draftyak-capability": "read",
			});
			expect(Object.keys(operations[index]?.responses ?? {})).toEqual([
				"200",
				"400",
				"403",
				"404",
				"503",
			]);
			expect(operations[index]?.responses["200"]?.content["application/json"]).toEqual({
				schema: { $ref: `#/components/schemas/${response.schemaRef}` },
				"x-draftyak-max-bytes": 1_048_576,
			});
		}
		expect(Object.keys(document.components.schemas)).toEqual([
			"DYTEST.Settings",
			ref("ConversationPage"),
			ref("MessagePage"),
			ref("MessageBody"),
			native("MailSearchRequest"),
			native("MailSearchPage"),
		]);
		expect(document.components.schemas[ref("ConversationPage")]).toEqual({
			type: "object",
			properties: {
				accountId: id,
				nextBefore: {
					$ref: `#/components/schemas/${ref("ConversationPage")}/$defs/${ref("PageCursor")}`,
				},
			},
			$defs: { [ref("PageCursor")]: cursor },
		});
	});

	it.each([
		["a missing route", [conversations, messages, search]],
		["a search without its route", [conversations, messages, body]],
		["a repeated route", [conversations, messages, body, search, body]],
		[
			"a search by its address",
			[conversations, messages, body, { ...search, method: "GET" } as typeof search],
		],
		[
			"a larger search request",
			[
				conversations,
				messages,
				body,
				{ ...search, request: { ...search.request, maxBytes: 4097 } },
			],
		],
		[
			"another size",
			[conversations, messages, search, { ...body, response: { ...body.response, maxBytes: 5 } }],
		],
		[
			"another right",
			[
				conversations,
				messages,
				search,
				{ ...body, security: { nativeOnly: true, capability: "admin" } } as typeof body,
			],
		],
		[
			"fewer refusals",
			[conversations, messages, search, { ...body, errors: body.errors.slice(1) }],
		],
	])("refuses %s", (_, routes) => {
		expect(() => describeRoutes([settings, ...routes])).toThrow("Invalid native API description");
	});

	it("refuses missing, additional and open schemas", () => {
		const { [ref("MessageBody")]: _, ...missing } = schemas;
		for (const input of [
			missing,
			{ ...schemas, DYTEST: { type: "object" } },
			{ ...schemas, [ref("MessageBody")]: { type: "string" } },
			{ ...schemas, [ref("MessageBody")]: { type: "object", not: { $ref: "#/$defs/none" } } },
		])
			expect(() => describeRoutes([conversations, messages, body, search], input)).toThrow(
				"Invalid native API description",
			);
	});
});
