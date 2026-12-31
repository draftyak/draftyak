import { readFileSync } from "node:fs";
import { CONFIRMATION_PRESETS } from "@draftyak/protocol/entities/device";
import { expect, it, vi } from "vitest";
import { createNativeMailApiRoutes } from "../../src/api/mail-routes.ts";
import { NATIVE_API_ROUTE_DESCRIPTORS } from "../../src/api/router.ts";
import type { PeerFacts } from "../../src/authz/decide.ts";
import type { NativeDevicePeer } from "../../src/authz/native-peer.ts";
import {
	DEVICE_ROUTE_ALLOWLIST,
	decideDeviceRequest,
} from "../../src/identity/device-routes/allowlist.ts";
import type { HubSession } from "../../src/lifecycle/session.ts";

vi.mock("../../src/api/mail.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../src/api/mail.ts")>()),
	createNativeMailReads: () => ({
		pageConversations: () => undefined,
		pageMessages: () => undefined,
		getMessageBody: () => undefined,
	}),
}));

// The desktop app's Rust tests compare their own table of hub operations with this file. After a
// route changed on purpose, `pnpm --filter @draftyak/hub exec vitest run native-table -u` writes it
// anew. A route that the hub serves by then has to leave `device-routes-awaited.json` beside it.
const FIXTURE = "../../../../crates/draftyak-transport/tests/fixtures/device-routes.json";
const ID = "01JAZ3W3B6Q8M2V0G5T9K4X7RH";
const VALUES = { id: ID, cursor: `1700000000000.${ID}`, revision: "7" } as const;
/**
 * Where every answer about one item names it, so that no other item's answer passes for it. Null
 * where some answers don't name it.
 */
const ITEMS: ReadonlyMap<string, string | null> = new Map([
	["cancelOutboxItem", "/outboxId"],
	["discardDraft", "/current/draft/id"],
	["getAccount", "/account/id"],
	["getCurrentDraft", "/draft/id"],
	["getMessageBody", "/messageId"],
	["getOutboxItem", "/id"],
	["listConversationDrafts", "/conversationId"],
	["narrowDeviceCapabilities", null],
	["pageConversations", "/accountId"],
	["pageDraftRevisions", "/draftId"],
	["pageMessages", "/conversationId"],
	["pageOutboxItems", "/accountId"],
	["requestDraftSend", null],
	["saveDraftRevision", "/current/draft/id"],
	["startReplyDraft", "/messageId"],
	["stopAutoDraft", null],
	["withdrawProvider", null],
]);
const desktop: PeerFacts = {
	role: "device",
	known: true,
	revoked: false,
	epoch: 1,
	confirmedEpoch: 1,
	capabilities: CONFIRMATION_PRESETS.desktop,
	sidecarClaim: false,
	bootstrapDone: true,
};

interface Schema {
	readonly $ref?: string;
	readonly oneOf?: readonly Schema[];
	readonly properties?: Readonly<Record<string, Schema>>;
	readonly pattern?: string;
	readonly type?: string;
}
interface Description {
	readonly parameters?: readonly {
		readonly name: string;
		readonly in: "path" | "query";
		readonly required: boolean;
		readonly schema: Schema;
	}[];
	readonly responses: Readonly<
		Record<string, { readonly content: Readonly<Record<string, { readonly schema: Schema }>> }>
	>;
}
const openapi = JSON.parse(
	readFileSync(new URL("../../openapi.json", import.meta.url), "utf8"),
) as { readonly paths: Readonly<Record<string, Readonly<Record<string, Description>>>> };

function described(method: string, path: string): Description {
	const found = openapi.paths[path]?.[method.toLowerCase()];
	if (found === undefined) throw new Error(`DYTEST ${method} ${path} has no description`);
	return found;
}
const matches = ({ pattern, type }: Schema, value: string): boolean =>
	pattern === undefined
		? type === "integer" && /^\d+$/.test(value)
		: new RegExp(pattern).test(value);

function parametersOf(method: string, path: string) {
	return (described(method, path).parameters ?? []).map(({ name, in: place, required, schema }) => {
		const form = (["id", "cursor", "revision"] as const).find((each) =>
			matches(schema, VALUES[each]),
		);
		if (form === undefined) throw new Error(`DYTEST ${name} has a form the desktop doesn't know`);
		return { name, in: place, required, form };
	});
}
type Parameters = ReturnType<typeof parametersOf>;

function target(path: string, parameters: Parameters): string {
	const query = parameters.filter((each) => each.in === "query");
	return (
		parameters.reduce((filled, { name, form }) => filled.replace(`{${name}}`, VALUES[form]), path) +
		query.map(({ name, form }, at) => `${at === 0 ? "?" : "&"}${name}=${VALUES[form]}`).join("")
	);
}

const products = DEVICE_ROUTE_ALLOWLIST.filter(
	({ contract, state }) => contract === "product-api" && state === "served",
).map(({ id, method, path }) => {
	const descriptor = NATIVE_API_ROUTE_DESCRIPTORS.find((each) => each.operationId === id);
	if (descriptor === undefined) throw new Error(`DYTEST ${id} has no descriptor`);
	const parameters = parametersOf(method, path);
	const fewest = parameters.filter(({ required }) => required);
	return {
		id,
		method,
		parameters,
		requestBytes: descriptor.request.maxBytes,
		responseBytes: descriptor.response.maxBytes,
		item: ITEMS.get(id) ?? null,
		// The shortest and the longest request that the route takes.
		targets: [...new Set([target(path, fewest), target(path, parameters)])],
	};
});

/** The schemas at a JSON pointer, through references and in every branch of a union. */
function schemasAt(schema: Schema | undefined, names: readonly string[]): (Schema | undefined)[] {
	if (schema?.$ref !== undefined) {
		const found = schema.$ref
			.split("/")
			.slice(1)
			.reduce<unknown>(
				(node, key) => (node as Record<string, unknown> | undefined)?.[key],
				openapi,
			);
		return schemasAt(found as Schema | undefined, names);
	}
	if (schema?.oneOf !== undefined) return schema.oneOf.flatMap((each) => schemasAt(each, names));
	const [name, ...rest] = names;
	return name === undefined ? [schema] : schemasAt(schema?.properties?.[name], rest);
}

it("gives the desktop app the routes it has to know", async () => {
	const rows = DEVICE_ROUTE_ALLOWLIST.map((row) => {
		const product = row.contract === "product-api" && products.find(({ id }) => id === row.id);
		return product ? { ...row, ...product } : row;
	});
	await expect(`${JSON.stringify(rows, null, "\t")}\n`).toMatchFileSnapshot(FIXTURE);
});

it("answers each of the targets given to the desktop app", () => {
	const mail = createNativeMailApiRoutes({} as HubSession);
	const peer = Object.freeze({}) as NativeDevicePeer;
	expect(products.length).toBeGreaterThan(0);
	for (const { method, targets } of products)
		for (const each of targets) {
			expect(decideDeviceRequest(desktop, method, each), each).toBeUndefined();
			// A malformed target would be refused before anything is looked for.
			const answer = mail.dispatch(peer, method, each, undefined);
			if (answer !== undefined) expect(answer.status, each).toBe(404);
		}
});

it("names the requested item in every answer about one item", () => {
	const single = products.filter(({ parameters }) => parameters.some(({ required }) => required));
	expect(single.length).toBeGreaterThan(0);
	for (const { id, method, item } of single) {
		expect(ITEMS.has(id), id).toBe(true);
		if (item === null) continue;
		const { path } = DEVICE_ROUTE_ALLOWLIST.find((row) => row.id === id) ?? { path: "" };
		const schema = described(method, path).responses["200"]?.content["application/json"]?.schema;
		const found = schemasAt(schema, item.split("/").slice(1));
		expect(found.length, id).toBeGreaterThan(0);
		for (const each of found) expect(matches(each ?? {}, ID), id).toBe(true);
	}
});
