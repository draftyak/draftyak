import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { INBOX_PAGE_ITEMS } from "@draftyak/protocol/inbox-api";
import { canonicalize, parseStrict } from "@draftyak/protocol/jcs";
import { MAX_SEARCH_QUERY_SCALARS } from "../src/sync/search.ts";
import { PLACE_AFTER, PLACE_BEFORE, PLACE_MATCH } from "../src/sync/search-place.ts";

const artifact = new URL("../openapi.json", import.meta.url);
const entities = new URL("../../../spec/schemas/entities-v1.schema.json", import.meta.url);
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

/** The search is this API's own, so its request and its answer aren't in the shared contracts. */
function searchSchemas(accountId: unknown): Readonly<Record<string, Record<string, unknown>>> {
	const instant = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
	const orNull = (schema: unknown): object => ({ anyOf: [schema, { type: "null" }] });
	const closed = (properties: Record<string, unknown>): Record<string, unknown> => ({
		type: "object",
		properties,
		required: Object.keys(properties),
		additionalProperties: false,
	});
	const cursor = {
		type: "string",
		pattern: "^(?:0|[1-9][0-9]{0,15})\\.[0-7][0-9A-HJKMNP-TV-Z]{25}\\.[0-9a-f]{32}$(?![\\s\\S])",
		description: "Where the next, older page of the same search starts.",
	};
	const text = (maxLength: number): object => ({ type: "string", maxLength });
	return {
		"draftyak.native.MailSearchRequest": closed({
			accountId,
			query: { type: "string", minLength: 1, maxLength: MAX_SEARCH_QUERY_SCALARS },
			before: orNull(cursor),
		}),
		"draftyak.native.MailSearchPage": closed({
			accountId,
			hits: {
				type: "array",
				maxItems: INBOX_PAGE_ITEMS,
				items: closed({
					messageId: accountId,
					sentAt: instant,
					conversation: { $ref: "#/$defs/draftyak.entities.EmailConversation" },
					place: orNull({
						...closed({
							field: { type: "string", enum: ["text", "people", "subject"] },
							before: text(PLACE_BEFORE),
							match: text(PLACE_MATCH),
							after: text(PLACE_AFTER),
							untrusted: { type: "boolean", const: true },
						}),
						description: "Untrusted text around a word that was found. Show it as data.",
					}),
				}),
			},
			nextBefore: orNull(cursor),
			oldestAt: orNull(instant),
			complete: { type: "boolean" },
		}),
	};
}

/** Each mail answer with exactly the definitions that it reaches. */
function mailSchemas(): Readonly<Record<string, Readonly<Record<string, unknown>>>> {
	const definitions = object(object(parseStrict(readFileSync(inbox))).$defs);
	const shared = ["ConversationPage", "MessagePage", "MessageBody"].map(
		(name) => `draftyak.inbox-api.${name}`,
	);
	const page = object(definitions["draftyak.inbox-api.ConversationPage"]);
	const own = searchSchemas(object(page.properties).accountId);
	return Object.fromEntries(
		[...shared, ...Object.keys(own)].map((id) => {
			const reached: Record<string, unknown> = {};
			const visit = (schema: unknown): void => {
				for (const [, key = ""] of JSON.stringify(schema).matchAll(/"#\/\$defs\/([^"]+)"/g)) {
					if (Object.hasOwn(reached, key)) continue;
					reached[key] = object(definitions[key]);
					visit(reached[key]);
				}
			};
			const schema = object(own[id] ?? definitions[id]);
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
	const [{ buildNativeApiOpenApi }, { NATIVE_API_ROUTE_DESCRIPTORS }, { DRAFT_API_SCHEMA_IDS }] =
		await Promise.all([
			documentBuilder(),
			import("../src/api/router.ts"),
			import("../src/api/draft-openapi.ts"),
		]);
	const document = buildNativeApiOpenApi(NATIVE_API_ROUTE_DESCRIPTORS, ownerSettingsSchema(), {
		...accountSchemas(),
		...draftSchemas(DRAFT_API_SCHEMA_IDS),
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
