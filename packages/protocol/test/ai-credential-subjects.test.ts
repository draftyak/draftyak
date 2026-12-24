import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { adminFixture, adminSubject } from "../scripts/vectors/device-api/admin.ts";
import {
	AI_INSTANCE,
	type AiSubjectName,
	aiSubject,
	aiSubjectNames,
	generate,
} from "../scripts/vectors/device-api/ai-credential.ts";
import { encoded } from "../scripts/vectors/device-api/cases.ts";
import { SNAPSHOT_IDS } from "../scripts/vectors/snapshot.ts";
import * as api from "../src/device-api.ts";
import { jcsSha256 } from "../src/hash.ts";
import { canonicalize, parseStrict } from "../src/jcs.ts";
import { ADMIN_KINDS } from "../src/statements.ts";

type Value = Record<string, unknown>;
interface Fixture {
	challenge: Value;
	review: Value;
	request: Value;
	context: { hub: string; device: string };
}
interface Case {
	id: string;
	action: string;
	valid: boolean;
	value?: unknown;
	receivedHex?: string;
	padToBytes?: number;
}
const root = path.resolve(import.meta.dirname, "../../../spec");
const read = (file: string): Value => JSON.parse(readFileSync(path.join(root, file), "utf8"));
const vectors = read("vectors/device-api/ai-credential.json") as {
	subjects: {
		id: string;
		schema: string;
		kind: string;
		value: unknown;
		jcs: string;
		sha256: string;
	}[];
	cases: Case[];
};
const kinds: Readonly<Record<AiSubjectName, api.AdminReviewKind>> = {
	"ai-connect": "ai.credential-connect",
	"ai-disconnect": "ai.credential-disconnect",
};
const schemas = {
	"ai-connect": api.AdminAiConnectSubject,
	"ai-disconnect": api.AdminAiDisconnectSubject,
};
const otherName = (name: AiSubjectName): AiSubjectName =>
	name === "ai-connect" ? "ai-disconnect" : "ai-connect";
const fixture = (kind: string, subject?: unknown): Fixture =>
	adminFixture(kind, subject) as unknown as Fixture;
const check = (f: Fixture): boolean =>
	api.checkChallenge(f.challenge, f.review, f.request, f.context);
const statementOf = (f: Fixture): Value =>
	JSON.parse(Buffer.from(f.challenge.statement as string, "base64url").toString("utf8"));
const signed = (f: Fixture, change: Value): Fixture => ({
	...f,
	challenge: { ...f.challenge, statement: encoded({ ...statementOf(f), ...change }) },
});
const ids = (count: number): string[] =>
	Array.from({ length: count }, (_, n) => `01JAZ3W3B6Q8M2V0G5T9K${n.toString().padStart(5, "0")}`);

describe("ai credential review kinds", () => {
	it("follow data.backup in ADMIN_KINDS order in the frozen list", () => {
		const at = api.ADMIN_REVIEW_KINDS.indexOf("data.backup");
		expect(api.ADMIN_REVIEW_KINDS.slice(at + 1)).toEqual([
			"ai.credential-connect",
			"ai.credential-disconnect",
		]);
		expect(api.ADMIN_REVIEW_KINDS).toEqual(
			ADMIN_KINDS.filter((kind) => (api.ADMIN_REVIEW_KINDS as readonly string[]).includes(kind)),
		);
		expect(Object.isFrozen(api.ADMIN_REVIEW_KINDS)).toBe(true);
	});
	it("leave Gmail's account kinds and the ai subjects apart", () => {
		for (const name of aiSubjectNames)
			for (const kind of ["account.connect", "account.disconnect", "account.mode-full"]) {
				const f = fixture(kind, aiSubject(name));
				expect(api.OperationReview.safeParse(f.review).success, `${kind} ${name}`).toBe(false);
				expect(check(f), `${kind} ${name}`).toBe(false);
			}
		for (const kind of Object.values(kinds))
			for (const name of ["email", "chat", "connect-email", "connect-chat"] as const)
				expect(
					api.OperationReview.safeParse(fixture(kind, adminSubject(name)).review).success,
					`${kind} ${name}`,
				).toBe(false);
	});
	it("take exactly the instance as the request's id", () => {
		for (const kind of Object.values(kinds)) {
			expect(api.OperationRequest.safeParse({ kind, ids: [AI_INSTANCE] }).success, kind).toBe(true);
			for (const list of [
				[],
				[AI_INSTANCE, SNAPSHOT_IDS.account],
				ids(100),
				[AI_INSTANCE.toLowerCase()],
			])
				expect(api.OperationRequest.safeParse({ kind, ids: list }).success, `${kind} ${list}`).toBe(
					false,
				);
		}
	});
	it("refuse a connect request that carries the flow or the plan choice", () => {
		const request = { kind: "ai.credential-connect", ids: [AI_INSTANCE] };
		expect(api.OperationRequest.safeParse(request).success).toBe(true);
		for (const member of [
			{ flow: "hub" },
			{ flow: "transfer" },
			{ enablePlan: false },
			{ enablePlan: true },
		])
			expect(
				api.OperationRequest.safeParse({ ...request, ...member }).success,
				JSON.stringify(member),
			).toBe(false);
	});
});

describe("ai credential subjects", () => {
	it("hold exactly their members, none of them a host, credential, PIN or code", () => {
		const defs = read("schemas/device-api-v1.schema.json").$defs as Record<string, Value>;
		for (const [id, members] of [
			["AdminAiConnectSubject", ["account", "enablePlan", "flow", "instance", "name"]],
			["AdminAiDisconnectSubject", ["account", "instance", "name"]],
		] as const) {
			const definition = defs[`draftyak.device-api.${id}`] as Value;
			expect(definition.additionalProperties, id).toBe(false);
			expect((definition.required as string[]).toSorted(), id).toEqual(members);
			expect(Object.keys(definition.properties as Value).toSorted(), id).toEqual(members);
		}
		for (const name of aiSubjectNames) {
			const subject = aiSubject(name);
			expect(schemas[name].safeParse(subject).success, name).toBe(true);
			for (const member of Object.keys(subject)) {
				const { [member]: _, ...missing } = subject;
				expect(schemas[name].safeParse(missing).success, `${name} without ${member}`).toBe(false);
			}
			for (const member of [
				"token",
				"secret",
				"pin",
				"code",
				"credential",
				"password",
				"clientId",
				"issuer",
				"host",
				"url",
			])
				expect(schemas[name].safeParse({ ...subject, [member]: "x" }).success, member).toBe(false);
		}
	});
	it("sit in the schema catalogue as the exported objects", () => {
		expect(api.DEVICE_API_SCHEMAS.AdminAiConnectSubject).toBe(api.AdminAiConnectSubject);
		expect(api.DEVICE_API_SCHEMAS.AdminAiDisconnectSubject).toBe(api.AdminAiDisconnectSubject);
	});
	it("match every recorded subject's canonical JSON and SHA-256", () => {
		expect(vectors.subjects).toHaveLength(6);
		for (const entry of vectors.subjects) {
			expect(canonicalize(entry.value), entry.id).toBe(entry.jcs);
			expect(jcsSha256(entry.value), entry.id).toBe(entry.sha256);
			expect(api.DEVICE_API_SCHEMAS[entry.schema]?.safeParse(entry.value).success, entry.id).toBe(
				true,
			);
			expect(api.OperationReview.safeParse(fixture(entry.kind, entry.value).review).success).toBe(
				true,
			);
		}
	});
	it("accept both flows, both plan choices and a null account, and refuse other forms", () => {
		const connect = aiSubject("ai-connect"),
			disconnect = aiSubject("ai-disconnect");
		for (const flow of ["hub", "transfer"])
			for (const enablePlan of [false, true])
				for (const account of ["owner@example.test", null])
					expect(
						api.AdminAiConnectSubject.safeParse({ ...connect, flow, enablePlan, account }).success,
						`${flow} ${enablePlan} ${account}`,
					).toBe(true);
		for (const change of [
			{ flow: "browser" },
			{ flow: "HUB" },
			{ flow: null },
			{ enablePlan: "true" },
			{ enablePlan: 1 },
			{ enablePlan: null },
			{ account: "" },
			{ account: "owner" },
			{ account: "owner@Example.test" },
			{ account: 1 },
			{ name: "" },
			{ name: " Drafting assistant" },
			{ name: "x".repeat(65) },
			{ instance: AI_INSTANCE.toLowerCase() },
			{ instance: `8${AI_INSTANCE.slice(1)}` },
		])
			expect(
				api.AdminAiConnectSubject.safeParse({ ...connect, ...change }).success,
				JSON.stringify(change),
			).toBe(false);
		expect(api.AdminAiDisconnectSubject.safeParse({ ...disconnect, account: null }).success).toBe(
			true,
		);
		for (const change of [
			{ account: "owner" },
			{ name: "" },
			{ instance: "x" },
			{ flow: "hub" },
			{ enablePlan: false },
		])
			expect(
				api.AdminAiDisconnectSubject.safeParse({ ...disconnect, ...change }).success,
				JSON.stringify(change),
			).toBe(false);
	});
});

describe("ai credential reviews and the admin.v1 row", () => {
	it("bind every member through the digest", () => {
		const changes: Readonly<Record<AiSubjectName, [string, unknown][]>> = {
			"ai-connect": [
				["instance", SNAPSHOT_IDS.author],
				["name", "Writing assistant"],
				["flow", "transfer"],
				["enablePlan", true],
				["account", "other@example.test"],
				["account", null],
			],
			"ai-disconnect": [
				["instance", SNAPSHOT_IDS.author],
				["name", "Writing assistant"],
				["account", "other@example.test"],
				["account", null],
			],
		};
		for (const name of aiSubjectNames) {
			const f = fixture(kinds[name]);
			expect(check(f), name).toBe(true);
			for (const [member, value] of changes[name]) {
				const subject = { ...aiSubject(name), [member]: value };
				const review = { ...f.review, subject, digest: jcsSha256(subject) };
				expect(api.OperationReview.safeParse(review).success, `${name} ${member}`).toBe(true);
				expect(check({ ...f, review }), `${name} ${member}`).toBe(false);
			}
		}
	});
	it("accept each kind's own statement and refuse one signed for anything else", () => {
		for (const name of aiSubjectNames) {
			const kind = kinds[name],
				f = fixture(kind);
			expect(check(f), kind).toBe(true);
			for (const other of ADMIN_KINDS.filter((each) => each !== kind))
				expect(check(signed(f, { kind: other })), `${kind} as ${other}`).toBe(false);
			for (const subject of [aiSubject(otherName(name)), { ...aiSubject(name), account: null }])
				expect(check(signed(f, { digest: jcsSha256(subject) })), kind).toBe(false);
			expect(check(signed(f, { op: SNAPSHOT_IDS.account })), kind).toBe(false);
			expect(check({ ...f, review: { ...f.review, kind: kinds[otherName(name)] } }), kind).toBe(
				false,
			);
		}
	});
	it("refuse a repeated subject member in received bytes, and a review past the route's cap", () => {
		const byId = new Map(vectors.cases.map((item) => [item.id, item]));
		for (const name of aiSubjectNames) {
			const kind = kinds[name];
			const prefix = `ai-credential-response-operation-review-${kind}-received`;
			const received = byId.get(prefix);
			expect(received?.valid, prefix).toBe(true);
			expect(Buffer.from(received?.receivedHex ?? "", "hex").toString("utf8")).toBe(
				canonicalize(fixture(kind).review),
			);
			const labels = ["account-repeated", "account-repeated-null"];
			if (name === "ai-connect") labels.push("flow-repeated", "flow-repeated-transfer");
			for (const label of labels) {
				const copy = byId.get(`${prefix}-${label}`);
				expect(copy?.valid, label).toBe(false);
				const bytes = Buffer.from(copy?.receivedHex ?? "", "hex");
				const lenient = JSON.parse(bytes.toString("utf8")) as Value;
				expect(() => parseStrict(bytes), label).toThrow();
				expect(api.checkRouteResponseBytes("operation-review", bytes), label).toBe(false);
				// Only the repeat refuses a copy whose values agree.
				if (label.endsWith("-repeated"))
					expect(api.OperationReview.safeParse(lenient).success, label).toBe(true);
			}
			for (const length of [1_048_576, 1_048_577]) {
				const padded = byId.get(`${prefix}-${length}`);
				expect(padded, `${length}`).toMatchObject({
					padToBytes: length,
					valid: length === 1_048_576,
				});
				const json = Buffer.from(JSON.stringify(padded?.value));
				const bytes = Buffer.concat([json, Buffer.alloc(length - json.length, 32)]);
				expect(api.checkRouteResponseBytes("operation-review", bytes), `${length}`).toBe(
					length === 1_048_576,
				);
			}
		}
	});
	it("never throw on hostile ai reviews", () => {
		const fail = (): never => {
			throw Error("hostile");
		};
		const hostile = (): object =>
			new Proxy(
				{},
				{
					get: fail,
					has: fail,
					ownKeys: fail,
					getOwnPropertyDescriptor: fail,
					getPrototypeOf: fail,
				},
			);
		for (const name of aiSubjectNames) {
			const f = fixture(kinds[name]);
			const getter: Value = { ...aiSubject(name) };
			Object.defineProperty(getter, "account", { enumerable: true, get: fail });
			for (const review of [
				{ ...f.review, subject: hostile() },
				{ ...f.review, subject: getter },
				hostile(),
			]) {
				expect(api.checkRouteResponse("operation-review", review), name).toBe(false);
				expect(api.checkChallenge(f.challenge, review, f.request, f.context), name).toBe(false);
			}
		}
	});
	it("keep the committed vector file as generated", () => {
		const [file] = generate();
		expect(file?.path).toBe("device-api/ai-credential.json");
		expect(jcsSha256(file?.content)).toBe(jcsSha256(read("vectors/device-api/ai-credential.json")));
	});
});
