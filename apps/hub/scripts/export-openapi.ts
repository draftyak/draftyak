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
const inbox = new URL("../../../spec/schemas/inbox-api-v1.schema.json", import.meta.url);
const OWNER_SETTINGS = "draftyak.entities.OwnerSettings";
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

const closed = (properties: Record<string, unknown>, optional: readonly string[] = []) => ({
	type: "object",
	properties,
	required: Object.keys(properties).filter((name) => !optional.includes(name)),
	additionalProperties: false,
});
const nullable = (schema: unknown) => ({ anyOf: [schema, { type: "null" }] });
const use = (name: string) => ({ $ref: `#/$defs/${name}` });
const definitions = (source: Record<string, unknown>, names: readonly string[]) =>
	Object.fromEntries(names.map((name) => [name, object(source[name])]));

function schedulingSchemas(): Readonly<Record<string, Readonly<Record<string, unknown>>>> {
	const entity = object(object(parseStrict(readFileSync(entities))).$defs);
	const summary = object(object(parseStrict(readFileSync(summaries))).$defs);
	const id = object(object(object(entity["draftyak.entities.ChatAccount"]).properties).id);
	const instant = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
	return {
		"draftyak.native.PolicyTightening": closed({
			autoDraftStopped: { type: "boolean" },
			consentWithdrawn: { type: "boolean" },
		}),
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

const INSTANCE_STATE_SCHEMAS = {
	"draftyak.native.AiInstanceState": {
		description:
			"What the owner may see of one AI instance, without a secret. The module of its provider defines the members.",
		type: "object",
		additionalProperties: true,
	},
};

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
	const oneOf = (names: readonly string[]) => ({ type: "string", enum: [...names] });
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
			$defs: definitions(entity, ["draftyak.entities.AccountMode"]),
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
			$defs: definitions(entity, [
				"draftyak.entities.AccountMode",
				"draftyak.entities.EmailAddress",
			]),
		},
	};
}

const DEVICE_CAPABILITY = "draftyak.entities.DeviceCapability";
const AUDIT_EVENT = "draftyak.entities.AuditEvent";

function listSchemas(): Readonly<Record<string, Readonly<Record<string, unknown>>>> {
	const entity = object(object(parseStrict(readFileSync(entities))).$defs);
	const device = object(object(entity["draftyak.entities.Device"]).properties);
	return {
		"draftyak.native.DevicePage": {
			...closed({
				epoch: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
				devices: {
					type: "array",
					maxItems: 50,
					items: closed({
						id: device.id,
						name: device.name,
						keyClass: nullable(device.keyClass),
						capabilities: {
							type: "array",
							uniqueItems: true,
							items: use(DEVICE_CAPABILITY),
							description:
								"What the device may do now: nothing if it is unconfirmed, revoked or has a test key.",
						},
						confirmedEpoch: device.confirmedEpoch,
						revoked: device.revoked,
						pairedAt: device.pairedAt,
						spkiSha256: device.spkiSha256,
						approvalKey: device.approvalKey,
					}),
				},
				nextId: nullable(device.id),
			}),
			$defs: definitions(entity, [
				DEVICE_CAPABILITY,
				"draftyak.entities.KeyClass",
				"draftyak.entities.PublicKeySpki",
				"draftyak.pairing.DisplayName",
			]),
		},
		"draftyak.native.AuditPage": {
			...closed({
				events: { type: "array", maxItems: 50, items: use(AUDIT_EVENT) },
				nextId: nullable(device.id),
			}),
			$defs: definitions(entity, [AUDIT_EVENT, "draftyak.entities.AuditActor"]),
		},
	};
}

function deviceCapabilitiesSchemas() {
	const entity = object(object(parseStrict(readFileSync(entities))).$defs);
	const capabilities = {
		type: "array",
		minItems: 1,
		uniqueItems: true,
		items: { $ref: `#/$defs/${DEVICE_CAPABILITY}` },
	};
	const body = (properties: Record<string, unknown>) => ({
		type: "object",
		properties,
		required: Object.keys(properties),
		additionalProperties: false,
		$defs: { [DEVICE_CAPABILITY]: object(entity[DEVICE_CAPABILITY]) },
	});
	return {
		deviceId: object(object(object(entity["draftyak.entities.Device"]).properties).id),
		bodies: {
			"draftyak.native.KeptCapabilities": body({ capabilities }),
			"draftyak.native.NarrowedDevice": body({
				capabilities,
				reapproval: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
			}),
		},
	};
}

/** Each schema with every definition that it refers to, however deep. */
function draftSchemas(
	ids: readonly string[],
): Readonly<Record<string, Readonly<Record<string, unknown>>>> {
	const definitions = object(object(parseStrict(readFileSync(inbox))).$defs);
	const collect = (value: unknown, found: Map<string, unknown>): Map<string, unknown> => {
		if (Array.isArray(value)) for (const entry of value) collect(entry, found);
		else if (value !== null && typeof value === "object")
			for (const [key, entry] of Object.entries(value)) {
				if (key !== "$ref") {
					collect(entry, found);
					continue;
				}
				const id = String(entry).slice("#/$defs/".length);
				if (found.has(id)) continue;
				found.set(id, object(definitions[id]));
				collect(definitions[id], found);
			}
		return found;
	};
	return Object.fromEntries(
		ids.map((id) => {
			const schema = object(definitions[id]);
			return [id, { ...schema, $defs: Object.fromEntries(collect(schema, new Map())) }];
		}),
	);
}

function aiInstanceSchemas(): Readonly<Record<string, Readonly<Record<string, unknown>>>> {
	const entity = object(object(parseStrict(readFileSync(entities))).$defs);
	const id = object(object(object(entity["draftyak.entities.ChatAccount"]).properties).id);
	const training = object(entity["draftyak.entities.TrainingPosture"]);
	const text = (maxLength: number) => ({ type: "string", minLength: 1, maxLength });
	const choice = (values: unknown) => ({ type: "string", enum: values });
	const revision = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
	const fixed = { name: text(64), pluginId: text(214), profile: text(64) };
	const chosen = { model: nullable(text(256)), training: choice(training.enum) };
	const server = closed({
		endpoint: text(2048),
		format: choice(["json_schema", "json_object", "ollama"]),
		allowPlaintextLan: {
			type: "boolean",
			description: "The owner accepts that drafts cross the local network unencrypted.",
		},
	});
	const instance = closed({
		id,
		...fixed,
		endpoint: text(2048),
		...chosen,
		configurationRevision: revision,
		state: choice(["enabled", "disabled", "removing"]),
		destination: nullable(choice(["local", "local-network", "cloud"])),
	});
	return {
		"draftyak.native.AiInstanceList": closed({
			instances: { type: "array", maxItems: 32, items: instance },
		}),
		"draftyak.native.NewAiInstance": {
			...closed({ ...fixed, ...chosen, server: nullable(server) }),
			description:
				"A new AI instance. The server is null for a profile that has an address of its own. A key is never part of it: that has an operation of its own, which the owner approves with the PIN.",
		},
		"draftyak.native.AiInstanceChange": {
			...closed({ configurationRevision: revision, ...chosen, server }),
			required: ["configurationRevision"],
			description:
				"What changes about the AI instance in the revision its owner looked at; what is left out stays. Another address deletes the key, which was for the last one, and without an answer about training it counts as one that may train. Another address or another answer about training ends every account's choice of the instance and all that it was allowed.",
		},
		"draftyak.native.AiInstanceSaved": {
			...closed({ outcome: choice(["saved", "stale", "invalid", "limit"]), instance }),
			required: ["outcome"],
			description: "The instance is there only for the outcome saved.",
		},
		"draftyak.native.AiInstanceRemoval": {
			...closed({
				outcome: choice(["removed", "stale"]),
				notices: { type: "array", maxItems: 32, items: text(256) },
			}),
			required: ["outcome"],
			description:
				"The notices are there only for the outcome removed: what the owner still has to know.",
		},
	};
}

function accountProviderSchemas(): Readonly<Record<string, Readonly<Record<string, unknown>>>> {
	const entity = object(object(parseStrict(readFileSync(entities))).$defs);
	const id = object(object(object(entity["draftyak.entities.ChatAccount"]).properties).id);
	const whole = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
	const oneOf = (...names: string[]) => ({ type: "string", enum: names });
	const routing = closed({
		accountId: id,
		revision: whole,
		providerId: nullable(id),
		refusal: nullable(oneOf("not-chosen", "account", "provider", "not-allowed", "unavailable")),
		automatic: { type: "boolean" },
		permissions: {
			type: "array",
			maxItems: 256,
			items: closed({
				providerId: id,
				since: whole,
				lapsed: nullable(oneOf("provider", "account", "device", "other")),
			}),
		},
	});
	return {
		"draftyak.native.AccountProviderChoice": closed({ instanceId: nullable(id), revision: whole }),
		"draftyak.native.AccountProviderResult": closed({
			outcome: oneOf("chosen", "stale", "refused"),
			routing,
		}),
		"draftyak.native.AccountRouting": routing,
	};
}

const RUN_FAILURES = [
	"INVALID_OUTPUT",
	"REFUSED",
	"TRUNCATED",
	"UNEXPECTED",
	"KEY_REFUSED",
	"REQUEST_REFUSED",
	"RATE_LIMITED",
	"QUOTA_EXCEEDED",
	"TIMED_OUT",
	"UNAVAILABLE",
	"ROUTE_REFUSED",
	"DRAFT_CHANGED",
	"INTERRUPTED",
	"CANCELLED",
];
const DRAFT_REFUSALS = [
	"NOT_CHOSEN",
	"NOT_ALLOWED",
	"DISABLED",
	"MODEL_MISSING",
	"KEY_MISSING",
	"PLUGIN_OFF",
	"CONSENT_MISSING",
	"ACCOUNT_INACTIVE",
	"CHOICE_CHANGED",
	"DRAFT_FULL",
	"UNAVAILABLE",
];
function draftRunSchemas(): Readonly<Record<string, Readonly<Record<string, unknown>>>> {
	const entity = object(object(parseStrict(readFileSync(entities))).$defs);
	const id = object(object(object(entity["draftyak.entities.ChatAccount"]).properties).id);
	const whole = (minimum: number) => ({
		type: "integer",
		minimum,
		maximum: Number.MAX_SAFE_INTEGER,
	});
	const oneOf = (values: readonly string[]) => ({ type: "string", enum: values });
	const run = closed({
		id,
		draftId: id,
		accountId: id,
		instanceId: id,
		state: oneOf(["RUNNING", "SUCCEEDED", "FAILED", "CANCELLED"]),
		reason: nullable(oneOf(RUN_FAILURES)),
		destination: nullable(
			oneOf(["local", "local-network", "cloud-no-train", "cloud", "cloud-consumer-plan"]),
		),
		model: { type: "string", minLength: 1, maxLength: 256 },
		tokens: nullable(closed({ input: nullable(whole(0)), output: whole(0) })),
		draftRev: nullable(whole(1)),
		ownerNotes: nullable({ type: "string", maxLength: 1000 }),
		questions: { type: "array", maxItems: 5, items: { type: "string", maxLength: 300 } },
		omittedMessages: nullable(whole(0)),
		truncatedCharacters: nullable(whole(0)),
		retryAt: nullable(whole(0)),
		startedAt: whole(0),
		finishedAt: nullable(whole(0)),
	});
	return {
		"draftyak.native.DraftAsk": closed({
			draftId: id,
			expectedRev: whole(1),
			instruction: {
				description: "At most 8000 UTF-8 bytes; empty when the owner says nothing",
				type: "string",
				maxLength: 8000,
			},
			routingRevision: {
				...nullable(whole(0)),
				description: "The account's routing revision that the owner saw; null when none was shown",
			},
		}),
		"draftyak.native.DraftAskAnswer": closed({
			outcome: oneOf([
				"started",
				"conflict",
				"locked",
				"busy",
				"syncing",
				"incomplete",
				"unreadable",
				"refused",
			]),
			refusal: nullable(oneOf(DRAFT_REFUSALS)),
			run: nullable(run),
		}),
		"draftyak.native.DraftRun": run,
	};
}

/** Names the hub's own plugins, network profiles and request classes. */
async function pluginListSchema(): Promise<Readonly<Record<string, unknown>>> {
	const [{ AI_HTTP_PROFILES }, { PROFILE_CLASSES }, { BUNDLED_PLUGIN_IDS }] = await Promise.all([
		import("@draftyak/protocol/manifest/ai-http"),
		import("../src/plugins/broker/channel/profiles.ts"),
		import("../src/plugins/installer/policy.ts"),
	]);
	const entity = object(object(parseStrict(readFileSync(entities))).$defs);
	const { id, spkiSha256: sha256 } = object(object(entity["draftyak.entities.Device"]).properties);
	const oneOf = (...names: readonly string[]) => ({ type: "string", enum: names });
	const text = (maxLength: number, pattern: string) => ({
		type: "string",
		minLength: 1,
		maxLength,
		pattern: `^${pattern}$(?![\\s\\S])`,
	});
	const set = (items: unknown, minItems: number, maxItems: number) => ({
		type: "array",
		minItems,
		maxItems,
		uniqueItems: true,
		items,
	});
	const version = text(128, "[0-9A-Za-z.+-]+");
	return closed({
		plugins: {
			type: "array",
			maxItems: BUNDLED_PLUGIN_IDS.length,
			items: closed({
				id,
				pluginId: oneOf(...BUNDLED_PLUGIN_IDS),
				kind: oneOf("channel", "ai-provider"),
				versionId: id,
				version,
				state: {
					...oneOf("available", "staged", "enabled", "disabled", "quarantined"),
					description: "Enabled only while the owner's approval of this version holds.",
				},
				trust: oneOf("first-party"),
				runtime: oneOf("node"),
				isolation: oneOf("standard"),
				dataClasses: set(text(64, "[a-z][a-z0-9.-]+"), 1, 32),
				egress: closed({
					profile: oneOf(...Object.keys(PROFILE_CLASSES), ...AI_HTTP_PROFILES),
					hosts: {
						...set(text(253, "[a-z0-9.:-]+"), 0, 16),
						description: "Empty when the destination comes from a provider connection.",
					},
					access: set(oneOf(...PROFILE_CLASSES["gmail-v1"]), 0, PROFILE_CLASSES["gmail-v1"].length),
				}),
				digests: closed({
					package: {
						...text(95, "sha512-[A-Za-z0-9+/]{85}[AQgw]=="),
						description: "The package's SHA-512 integrity. The other digests are SHA-256.",
					},
					manifest: sha256,
					egress: sha256,
					send: nullable(sha256),
					surface: nullable(sha256),
				}),
				candidate: {
					...nullable(closed({ versionId: id, version })),
					description: "The version that waits for the owner's review.",
				},
			}),
		},
	});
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
	const [{ buildNativeApiOpenApi }, { withMailOperations }, { withDeviceCapabilities }] =
		await Promise.all([
			import("../src/api/openapi.ts"),
			import("../src/api/mail-openapi.ts"),
			import("../src/api/device-capabilities-openapi.ts"),
		]);
	return {
		buildNativeApiOpenApi: withDeviceCapabilities(
			withMailOperations(buildNativeApiOpenApi, mailSchemas()),
			deviceCapabilitiesSchemas(),
		),
	};
}

export async function nativeApiOpenApiBytes(): Promise<Uint8Array> {
	const [
		{ buildNativeApiOpenApi },
		{ NATIVE_API_ROUTE_DESCRIPTORS },
		flowValues,
		{ DRAFT_API_SCHEMA_IDS },
	] = await Promise.all([
		documentBuilder(),
		import("../src/api/router.ts"),
		import("../src/channels/gmail/connection/flow-values.ts"),
		import("../src/api/draft-openapi.ts"),
	]);
	const document = buildNativeApiOpenApi(NATIVE_API_ROUTE_DESCRIPTORS, ownerSettingsSchema(), {
		...accountSchemas(),
		...schedulingSchemas(),
		...INSTANCE_STATE_SCHEMAS,
		...gmailFlowSchemas(flowValues),
		...listSchemas(),
		...draftSchemas(DRAFT_API_SCHEMA_IDS),
		...aiInstanceSchemas(),
		"draftyak.native.PluginList": await pluginListSchema(),
		...accountProviderSchemas(),
		...draftRunSchemas(),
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
