import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalize, parseStrict } from "@draftyak/protocol/jcs";

const artifact = new URL("../openapi.json", import.meta.url);
const entities = new URL("../../../spec/schemas/entities-v1.schema.json", import.meta.url);
const summaries = new URL(
	"../../../spec/schemas/scheduled-summary-v1.schema.json",
	import.meta.url,
);
const relay = new URL("../../../spec/schemas/oauth-relay-v1.schema.json", import.meta.url);
const OWNER_SETTINGS = "draftyak.entities.OwnerSettings";
const inbox = new URL("../../../spec/schemas/inbox-api-v1.schema.json", import.meta.url);
const DEPENDENCIES = [
	"draftyak.tool-v1.IanaZone",
	"draftyak.entities.WorkingHours",
	"draftyak.entities.Weekday",
] as const;
const ACCOUNT = "draftyak.entities.Account";
const ACCOUNT_RECORD = "draftyak.native.AccountRecord";
const ACCOUNT_PAGE = "draftyak.native.AccountPage";
const ACCOUNT_DEPENDENCIES = [
	"draftyak.entities.ChatAccount",
	"draftyak.entities.AccountMode",
	"draftyak.entities.AccountStatus",
	"draftyak.normalized-change.ProviderId",
	"draftyak.entities.EmailAccount",
	"draftyak.entities.EmailAddress",
] as const;

function object(value: unknown): Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value))
		throw new Error("Invalid generated entity schema");
	return value as Record<string, unknown>;
}

/** Each mail answer with exactly the definitions that it reaches. */
function mailSchemas(): Readonly<Record<string, Readonly<Record<string, unknown>>>> {
	const definitions = object(object(parseStrict(readFileSync(inbox))).$defs);
	return Object.fromEntries(
		["ConversationPage", "MessagePage", "MessageBody"].map((name) => {
			const id = `draftyak.inbox-api.${name}`;
			const reached: Record<string, unknown> = {};
			const visit = (schema: unknown): void => {
				for (const [, key = ""] of JSON.stringify(schema).matchAll(/"#\/\$defs\/([^"]+)"/g)) {
					if (Object.hasOwn(reached, key)) continue;
					reached[key] = object(definitions[key]);
					visit(reached[key]);
				}
			};
			const schema = object(definitions[id]);
			visit(schema);
			return [id, { ...schema, $defs: reached }];
		}),
	);
}

function ownerSettingsSchema(): Readonly<Record<string, unknown>> {
	const definitions = object(object(parseStrict(readFileSync(entities))).$defs);
	return {
		...object(definitions[OWNER_SETTINGS]),
		$defs: Object.fromEntries(DEPENDENCIES.map((id) => [id, object(definitions[id])])),
	};
}

function accountSchemas(): Readonly<Record<string, Readonly<Record<string, unknown>>>> {
	const definitions = object(object(parseStrict(readFileSync(entities))).$defs);
	const account = object(definitions[ACCOUNT]);
	const dependencies = Object.fromEntries(
		ACCOUNT_DEPENDENCIES.map((id) => [id, object(definitions[id])]),
	);
	const id = object(object(object(definitions["draftyak.entities.ChatAccount"]).properties).id);
	const record = {
		type: "object",
		properties: {
			account: { $ref: "#/$defs/draftyak.entities.Account" },
			generation: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
		},
		required: ["account", "generation"],
		additionalProperties: false,
	};
	const page = {
		type: "object",
		properties: {
			accounts: {
				type: "array",
				maxItems: 100,
				items: { $ref: "#/$defs/draftyak.native.AccountRecord" },
			},
			nextId: { anyOf: [id, { type: "null" }] },
		},
		required: ["accounts", "nextId"],
		additionalProperties: false,
	};
	return {
		[ACCOUNT]: { ...account, $defs: dependencies },
		[ACCOUNT_RECORD]: { ...record, $defs: { [ACCOUNT]: account, ...dependencies } },
		[ACCOUNT_PAGE]: {
			...page,
			$defs: { [ACCOUNT_RECORD]: record, [ACCOUNT]: account, ...dependencies },
		},
	};
}

const SCHEDULED_ITEM = "draftyak.scheduled-summary.ScheduledItem";
const SCHEDULING_STATUS = "draftyak.hub-runtime.SchedulingStatus";
const ZONE = "draftyak.tool-v1.IanaZone";
const OUTBOX_ITEM = "draftyak.entities.OutboxItem";
const OUTBOX_STATE = "draftyak.entities.OutboxState";
const STATE_REASON = "draftyak.entities.StateReason";
const PROPOSED_BY = "draftyak.entities.ProposedBy";

function schedulingSchemas(): Readonly<Record<string, Readonly<Record<string, unknown>>>> {
	const entity = object(object(parseStrict(readFileSync(entities))).$defs);
	const summary = object(object(parseStrict(readFileSync(summaries))).$defs);
	const id = object(object(object(entity["draftyak.entities.ChatAccount"]).properties).id);
	const instant = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
	const closed = (properties: Record<string, unknown>) => ({
		type: "object",
		properties,
		required: Object.keys(properties),
		additionalProperties: false,
	});
	const nullable = (schema: unknown) => ({ anyOf: [schema, { type: "null" }] });
	const use = (name: string) => ({ $ref: `#/$defs/${name}` });
	const definitions = (source: Record<string, unknown>, names: readonly string[]) =>
		Object.fromEntries(names.map((name) => [name, object(source[name])]));
	return {
		"draftyak.native.SchedulingNotice": closed({ acknowledgedAt: nullable(instant) }),
		"draftyak.native.OutboxCancelResult": {
			...closed({
				outboxId: id,
				outcome: { type: "string", enum: ["cancelled", "unchanged"] },
				state: use(OUTBOX_STATE),
				stateReason: nullable(use(STATE_REASON)),
			}),
			$defs: definitions(entity, [OUTBOX_STATE, STATE_REASON]),
		},
		"draftyak.native.ScheduledSendPage": {
			...closed({
				scheduling: use(SCHEDULING_STATUS),
				holdsKnown: { type: "boolean" },
				sends: {
					type: "array",
					maxItems: 50,
					items: closed({
						item: use(OUTBOX_ITEM),
						summary: use(SCHEDULED_ITEM),
						inConversation: { type: "boolean" },
						accountMode: { type: "string", enum: ["full", "read_only"] },
						hold: nullable(
							closed({
								kind: {
									type: "string",
									enum: ["skew", "clock", "read", "account", "preflight", "data"],
								},
								since: instant,
							}),
						),
					}),
				},
				nextId: nullable(id),
			}),
			$defs: {
				...definitions(entity, [OUTBOX_ITEM, PROPOSED_BY, STATE_REASON]),
				...definitions(summary, [SCHEDULING_STATUS, SCHEDULED_ITEM, ZONE]),
			},
		},
	};
}

type FlowValues = typeof import("../src/channels/gmail/connection/flow-values.ts");

/** The sign-in flow's bodies. Shared fields have the rules of the account and the relay contract. */
function gmailFlowSchemas(
	values: FlowValues,
): Readonly<Record<string, Readonly<Record<string, unknown>>>> {
	const entity = object(object(parseStrict(readFileSync(entities))).$defs);
	const contract = object(object(parseStrict(readFileSync(relay))).$defs);
	const members = (schema: unknown) => object(object(schema).properties);
	const { address, alias, createdAt, disclosureVersion, historyLimitDays, id, mode } = members(
		entity["draftyak.entities.EmailAccount"],
	);
	const { expiresAt, remainingMs } = members(
		contract["draftyak.oauth-relay.GmailFlowAuthorization"],
	);
	const { clientId } = members(
		members(contract["draftyak.oauth-relay.GmailFlowClientRequest"]).client,
	);
	const closed = (properties: Record<string, unknown>, optional: readonly string[] = []) => ({
		type: "object",
		properties,
		required: Object.keys(properties).filter((name) => !optional.includes(name)),
		additionalProperties: false,
	});
	const nullable = (schema: unknown) => ({ anyOf: [schema, { type: "null" }] });
	const oneOf = (names: readonly string[]) => ({ type: "string", enum: [...names] });
	const definitions = (names: readonly string[]) =>
		Object.fromEntries(names.map((name) => [name, object(entity[name])]));
	return {
		"draftyak.native.GmailFlowStart": {
			oneOf: [
				{
					...closed({ alias, disclosureVersion, historyLimitDays, mode }, ["alias"]),
					description: "Connects a new mailbox. Without an alias, the hub picks a free one.",
				},
				{
					...closed({ accountId: id, disclosureVersion, mode }),
					description: "Signs an existing account in again.",
				},
			],
			$defs: definitions(["draftyak.entities.AccountMode"]),
		},
		"draftyak.native.GmailFlowCancel": closed({ flowId: id }),
		"draftyak.native.GmailFlowStatus": {
			...closed({
				accountId: id,
				address: nullable(address),
				alias,
				cleanup: {
					...oneOf(values.GMAIL_FLOW_CLEANUPS),
					description:
						"What became of a permission from Google: the one a failed flow was given, or the one of the client that a connected flow replaced. kept: the mailbox that signed in is connected here and works with it. unconfirmed: it may still exist at Google.",
				},
				clientId: nullable(clientId),
				createdAt,
				disclosureVersion,
				expiresAt,
				historyLimitDays,
				id,
				mode,
				phase: oneOf(values.GMAIL_FLOW_PHASES),
				reason: nullable(oneOf(values.GMAIL_FLOW_REASONS)),
				reconnect: { type: "boolean" },
				remainingMs,
			}),
			$defs: definitions(["draftyak.entities.AccountMode", "draftyak.entities.EmailAddress"]),
		},
	};
}

function formatDocument(document: unknown): Uint8Array {
	const manifestFile = createRequire(import.meta.url).resolve("@biomejs/biome/package.json");
	const manifest = object(JSON.parse(readFileSync(manifestFile, "utf8")));
	const declaredBin = typeof manifest.bin === "string" ? manifest.bin : object(manifest.bin).biome;
	if (manifest.name !== "@biomejs/biome" || typeof declaredBin !== "string" || declaredBin === "")
		throw new Error("Invalid OpenAPI formatter");
	const packageRoot = realpathSync(path.dirname(manifestFile));
	const bin = realpathSync(path.resolve(packageRoot, declaredBin));
	const relative = path.relative(packageRoot, bin);
	if (
		relative === "" ||
		path.isAbsolute(relative) ||
		relative === ".." ||
		relative.startsWith(`..${path.sep}`) ||
		!statSync(bin).isFile()
	)
		throw new Error("Invalid OpenAPI formatter");
	const formatted = spawnSync(
		process.execPath,
		[bin, "format", "--stdin-file-path", fileURLToPath(artifact)],
		{
			cwd: fileURLToPath(new URL("../../../", import.meta.url)),
			input: `${JSON.stringify(document, null, 2)}\n`,
			maxBuffer: 16 * 1024 * 1024,
			shell: false,
			windowsHide: true,
		},
	);
	if (
		formatted.error !== undefined ||
		formatted.status !== 0 ||
		formatted.signal !== null ||
		formatted.stdout.length === 0
	)
		throw new Error("OpenAPI formatting failed");
	return formatted.stdout;
}

async function documentBuilder() {
	const [{ buildNativeApiOpenApi }, { withMailOperations }] = await Promise.all([
		import("../src/api/openapi.ts"),
		import("../src/api/mail-openapi.ts"),
	]);
	return { buildNativeApiOpenApi: withMailOperations(buildNativeApiOpenApi, mailSchemas()) };
}

export async function nativeApiOpenApiBytes(): Promise<Uint8Array> {
	const [{ buildNativeApiOpenApi }, { NATIVE_API_ROUTE_DESCRIPTORS }, flowValues] =
		await Promise.all([
			documentBuilder(),
			import("../src/api/router.ts"),
			import("../src/channels/gmail/connection/flow-values.ts"),
		]);
	const document = buildNativeApiOpenApi(NATIVE_API_ROUTE_DESCRIPTORS, ownerSettingsSchema(), {
		...accountSchemas(),
		...schedulingSchemas(),
		...gmailFlowSchemas(flowValues),
	});
	const sorted = JSON.parse(canonicalize(document));
	return formatDocument(sorted);
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	if (args[0] === "--") args.shift();
	if (args.length > 1 || (args.length === 1 && args[0] !== "--check")) {
		console.error("usage: export-openapi [--check]");
		process.exitCode = 2;
		return;
	}
	try {
		const expected = await nativeApiOpenApiBytes();
		const existing = existsSync(artifact) ? readFileSync(artifact) : undefined;
		if (existing?.equals(expected)) {
			console.log("openapi: openapi.json is up to date");
			return;
		}
		if (args[0] === "--check") {
			console.error(
				"openapi: openapi.json is out of date; run pnpm --filter @draftyak/hub openapi",
			);
			process.exitCode = 1;
			return;
		}
		writeFileSync(artifact, expected);
		console.log("openapi: updated openapi.json");
	} catch {
		console.error("OPENAPI_EXPORT_FAILED");
		process.exitCode = 1;
	}
}

if (import.meta.main) await main();
