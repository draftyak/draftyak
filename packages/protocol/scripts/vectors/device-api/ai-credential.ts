import { jcsSha256 } from "../../../src/hash.ts";
import { canonicalize, parseStrict } from "../../../src/jcs.ts";
import type { VectorFile } from "../../vectors.ts";
import { SNAPSHOT_IAT, SNAPSHOT_IDS } from "../snapshot.ts";
import { statementBase } from "../statements/shared.ts";
import { type ApiCase, encoded } from "./cases.ts";
import { presets } from "./catalogue.ts";

type ObjectValue = Record<string, unknown>;
const id = SNAPSHOT_IDS;
const clone = <T>(value: T): T => structuredClone(value);

export type AiSubjectName = "ai-connect" | "ai-disconnect";
export const aiSubjectNames: readonly AiSubjectName[] = Object.freeze([
	"ai-connect",
	"ai-disconnect",
]);
// The AI instance every subject names; no other vector uses this ULID.
export const AI_INSTANCE = "01JAZ3W3B6Q8M2V0G5T9K4X7RN";

// Transcribed independently of the schemas, as admin.ts transcribes the review kinds.
const kindOf: Readonly<Record<AiSubjectName, string>> = {
	"ai-connect": "ai.credential-connect",
	"ai-disconnect": "ai.credential-disconnect",
};
const schemaOf: Readonly<Record<AiSubjectName, string>> = {
	"ai-connect": "AdminAiConnectSubject",
	"ai-disconnect": "AdminAiDisconnectSubject",
};

export function aiSubject(name: AiSubjectName): ObjectValue {
	const base = { instance: AI_INSTANCE, name: "Drafting assistant" };
	return name === "ai-connect"
		? { ...base, flow: "hub", enablePlan: false, account: "owner@example.test" }
		: { ...base, account: "owner@example.test" };
}
// The subject an ai kind's review holds, or undefined for every other kind.
export function aiSubjectFor(kind: string): AiSubjectName | undefined {
	return aiSubjectNames.find((name) => kindOf[name] === kind);
}

// A pending operation of `kind` whose review and signed statement both bind `subject`'s digest,
// built as admin.ts's adminFixture builds one.
function fixture(kind: string, subject: unknown, statementKind: string = kind): ObjectValue {
	const digest = jcsSha256(subject);
	const review = {
		id: id.op,
		kind,
		digest,
		subject: clone(subject),
		expiresAt: SNAPSHOT_IAT + 120000,
		remainingMs: 120000,
	};
	const statement = { ...statementBase(), op: id.op, kind: statementKind, digest };
	return {
		challenge: { kind: "admin.v1", id: id.op, statement: encoded(statement) },
		review,
		request: { kind: "admin.v1", id: id.op },
		context: { hub: statement.hub, device: statement.device },
	};
}
const part = (value: ObjectValue, name: string): ObjectValue => value[name] as ObjectValue;
const decode = (text: unknown): ObjectValue =>
	JSON.parse(Buffer.from(text as string, "base64url").toString("utf8"));
function signed(base: ObjectValue, change: ObjectValue): ObjectValue {
	const copy = clone(base);
	part(copy, "challenge").statement = encoded({
		...decode(part(copy, "challenge").statement),
		...change,
	});
	return copy;
}
// The review shows another record, with its own digest, while the statement keeps the old one.
function stale(base: ObjectValue, subject: ObjectValue): ObjectValue {
	const copy = clone(base);
	copy.review = { ...part(copy, "review"), subject, digest: jcsSha256(subject) };
	return copy;
}
const without = (value: ObjectValue, name: string): ObjectValue => {
	const copy = clone(value);
	delete copy[name];
	return copy;
};

// The canonical review with one subject member written twice: as it is, then again right after
// with `second`. A parse that keeps either value would read a review; a strict one refuses it.
function repeated(review: ObjectValue, member: string, second: unknown): string {
	const text = canonicalize(review);
	const name = `${JSON.stringify(member)}:`;
	const at = text.indexOf(name);
	if (at < 0 || text.indexOf(name, at + 1) >= 0) throw Error(`${member} occurs once`);
	const value = canonicalize(part(review, "subject")[member]);
	const end = at + name.length + value.length;
	if (text.slice(at + name.length, end) !== value) throw Error(`${member} as written`);
	const copy = `${text.slice(0, end)},${name}${canonicalize(second)}${text.slice(end)}`;
	JSON.parse(copy);
	try {
		parseStrict(copy);
	} catch {
		return copy;
	}
	throw Error(`${member} repeated`);
}

const ascii254 = `${"o".repeat(64)}@${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(61)}`;

// Each subject's canonical JSON and SHA-256, which both languages must match.
export function aiSubjectHashes(): ObjectValue[] {
	const connect = aiSubject("ai-connect"),
		disconnect = aiSubject("ai-disconnect");
	const entries: [string, AiSubjectName, ObjectValue][] = [
		["connect", "ai-connect", connect],
		["connect-transfer", "ai-connect", { ...connect, flow: "transfer" }],
		["connect-plan-no-account", "ai-connect", { ...connect, enablePlan: true, account: null }],
		["connect-unicode-name", "ai-connect", { ...connect, name: "Zoë's 助手 😀" }],
		["disconnect", "ai-disconnect", disconnect],
		["disconnect-no-account", "ai-disconnect", { ...disconnect, account: null }],
	];
	return entries.map(([label, name, value]) => ({
		id: `ai-credential-jcs-${label}`,
		schema: schemaOf[name],
		kind: kindOf[name],
		value,
		jcs: canonicalize(value),
		sha256: jcsSha256(value),
	}));
}

export function aiCredentialCases(): ApiCase[] {
	const cases: ApiCase[] = [];
	const add = (name: string, action: string, fields: ObjectValue, valid = false): void => {
		cases.push({ id: `ai-credential-${name}`, action, ...fields, valid });
	};
	const schema = (name: string, schemaName: string, value: unknown, valid: boolean): void =>
		add(name, "schema", { schema: schemaName, value }, valid);
	const connect = aiSubject("ai-connect"),
		disconnect = aiSubject("ai-disconnect");
	const connectKind = kindOf["ai-connect"],
		disconnectKind = kindOf["ai-disconnect"];

	// The connect subject: each member's rule.
	for (const [label, subject] of [
		["base", connect],
		["flow-transfer", { ...connect, flow: "transfer" }],
		["plan", { ...connect, enablePlan: true }],
		["account-null", { ...connect, account: null }],
		["plan-account-null", { ...connect, enablePlan: true, account: null }],
		["name-unicode", { ...connect, name: "Zoë's 助手 😀" }],
		["name-64-accented", { ...connect, name: "é".repeat(64) }],
		["name-64-emoji", { ...connect, name: "😀".repeat(64) }],
		["account-upper-case-local-part", { ...connect, account: "Owner@example.test" }],
		["account-unicode-local-part", { ...connect, account: "zoë@example.test" }],
		["account-254", { ...connect, account: ascii254 }],
	] as const)
		schema(`subject-connect-${label}`, "AdminAiConnectSubject", subject, true);
	for (const [label, subject] of [
		["name-65", { ...connect, name: "x".repeat(65) }],
		["name-empty", { ...connect, name: "" }],
		["name-leading-space", { ...connect, name: " Drafting assistant" }],
		["name-trailing-space", { ...connect, name: "Drafting assistant " }],
		["name-hidden", { ...connect, name: "Drafting\u{200b}assistant" }],
		["name-line-feed", { ...connect, name: "Drafting\nassistant" }],
		["name-number", { ...connect, name: 1 }],
		["name-null", { ...connect, name: null }],
		["missing-name", without(connect, "name")],
		["flow-browser", { ...connect, flow: "browser" }],
		["flow-upper-case", { ...connect, flow: "HUB" }],
		["flow-empty", { ...connect, flow: "" }],
		["flow-null", { ...connect, flow: null }],
		["flow-array", { ...connect, flow: ["hub"] }],
		["flow-number", { ...connect, flow: 1 }],
		["missing-flow", without(connect, "flow")],
		["plan-string", { ...connect, enablePlan: "true" }],
		["plan-one", { ...connect, enablePlan: 1 }],
		["plan-zero", { ...connect, enablePlan: 0 }],
		["plan-null", { ...connect, enablePlan: null }],
		["missing-plan", without(connect, "enablePlan")],
		["account-empty", { ...connect, account: "" }],
		["account-no-at", { ...connect, account: "owner.example.test" }],
		["account-single-label-domain", { ...connect, account: "owner@example" }],
		["account-upper-case-domain", { ...connect, account: "owner@Example.test" }],
		["account-space", { ...connect, account: "a b@example.test" }],
		["account-line-feed", { ...connect, account: "owner@example.test\n" }],
		["account-255", { ...connect, account: `o${ascii254}` }],
		["account-number", { ...connect, account: 1 }],
		["account-object", { ...connect, account: { address: "owner@example.test" } }],
		["missing-account", without(connect, "account")],
		["instance-lower-case", { ...connect, instance: AI_INSTANCE.toLowerCase() }],
		["instance-8", { ...connect, instance: `8${AI_INSTANCE.slice(1)}` }],
		["instance-25", { ...connect, instance: AI_INSTANCE.slice(1) }],
		["instance-i", { ...connect, instance: `${AI_INSTANCE.slice(0, 25)}I` }],
		["missing-instance", without(connect, "instance")],
		["issuer", { ...connect, issuer: "https://issuer.example.test" }],
		["host", { ...connect, host: "hub.example.test" }],
		["token", { ...connect, token: "token-test-0001" }],
		["pin", { ...connect, pin: "123456" }],
		["code", { ...connect, code: "code-test-0001" }],
		["client-id", { ...connect, clientId: "client-test-0001" }],
		["array", Object.values(connect)],
		["null", null],
	] as const)
		schema(`subject-connect-${label}`, "AdminAiConnectSubject", subject, false);

	// The disconnect subject.
	schema("subject-disconnect-base", "AdminAiDisconnectSubject", disconnect, true);
	schema(
		"subject-disconnect-account-null",
		"AdminAiDisconnectSubject",
		{ ...disconnect, account: null },
		true,
	);
	for (const [label, subject] of [
		["flow", { ...disconnect, flow: "hub" }],
		["plan", { ...disconnect, enablePlan: false }],
		["name-empty", { ...disconnect, name: "" }],
		["name-65", { ...disconnect, name: "x".repeat(65) }],
		["account-no-at", { ...disconnect, account: "owner.example.test" }],
		["account-upper-case-domain", { ...disconnect, account: "owner@Example.test" }],
		["instance-lower-case", { ...disconnect, instance: AI_INSTANCE.toLowerCase() }],
		["token", { ...disconnect, token: "token-test-0001" }],
		["missing-instance", without(disconnect, "instance")],
		["missing-name", without(disconnect, "name")],
		["missing-account", without(disconnect, "account")],
		["array", Object.values(disconnect)],
		["null", null],
	] as const)
		schema(`subject-disconnect-${label}`, "AdminAiDisconnectSubject", subject, false);

	// Reviews: each kind holds only its own subject; Gmail's account kinds hold neither.
	const review = (kind: string, subject: unknown): ObjectValue =>
		part(fixture(kind, subject), "review");
	const email = {
		channel: "email",
		account: id.account,
		alias: "gmail-1",
		address: "owner@example.test",
		createdAt: Date.parse("2026-10-12T15:00:00.000Z"),
	};
	for (const [label, value, valid] of [
		["connect", review(connectKind, connect), true],
		["disconnect", review(disconnectKind, disconnect), true],
		["connect-flow-transfer", review(connectKind, { ...connect, flow: "transfer" }), true],
		["connect-remaining-zero", { ...review(connectKind, connect), remainingMs: 0 }, true],
		["connect-subject-as-disconnect", review(disconnectKind, connect), false],
		["disconnect-subject-as-connect", review(connectKind, disconnect), false],
		["connect-subject-as-account-connect", review("account.connect", connect), false],
		["connect-subject-as-account-disconnect", review("account.disconnect", connect), false],
		["disconnect-subject-as-account-connect", review("account.connect", disconnect), false],
		["disconnect-subject-as-account-disconnect", review("account.disconnect", disconnect), false],
		["account-subject-as-disconnect", review(disconnectKind, email), false],
		[
			"connect-digest-of-transfer",
			{
				...review(connectKind, connect),
				digest: jcsSha256({ ...connect, flow: "transfer" }),
			},
			false,
		],
		["connect-remaining-120001", { ...review(connectKind, connect), remainingMs: 120001 }, false],
		[
			"disconnect-unknown-member",
			{ ...review(disconnectKind, disconnect), requester: id.device },
			false,
		],
	] as const)
		schema(`review-${label}`, "OperationReview", value, valid);

	// The operation-review route, as a value and as received bytes.
	for (const name of aiSubjectNames) {
		const kind = kindOf[name];
		const value = review(kind, aiSubject(name));
		const hex = (text: string): string => Buffer.from(text).toString("hex");
		const route = "operation-review";
		const prefix = `response-operation-review-${kind}`;
		add(prefix, "response", { route, value }, true);
		add(`${prefix}-received`, "response", { route, receivedHex: hex(canonicalize(value)) }, true);
		const copies: [string, string, unknown][] = [
			["account-repeated", "account", "owner@example.test"],
			["account-repeated-null", "account", null],
		];
		if (name === "ai-connect")
			copies.push(["flow-repeated", "flow", "hub"], ["flow-repeated-transfer", "flow", "transfer"]);
		for (const [label, member, second] of copies)
			add(`${prefix}-received-${label}`, "response", {
				route,
				receivedHex: hex(repeated(value, member, second)),
			});
		for (const length of [1_048_576, 1_048_577])
			add(
				`${prefix}-received-${length}`,
				"response",
				{ route, value, padToBytes: length },
				length === 1_048_576,
			);
	}

	// The admin.v1 row: the matching statement, then each field against its source.
	for (const [label, kind, subject] of [
		["connect", connectKind, connect],
		["connect-flow-transfer", connectKind, { ...connect, flow: "transfer" }],
		["connect-plan-account-null", connectKind, { ...connect, enablePlan: true, account: null }],
		["connect-name-unicode", connectKind, { ...connect, name: "Zoë's 助手 😀" }],
		["disconnect", disconnectKind, disconnect],
		["disconnect-account-null", disconnectKind, { ...disconnect, account: null }],
	] as const)
		add(`challenge-${label}`, "challenge", fixture(kind, subject), true);
	const digests: Readonly<Record<AiSubjectName, [string, ObjectValue][]>> = {
		"ai-connect": [
			["transfer", { ...connect, flow: "transfer" }],
			["plan", { ...connect, enablePlan: true, account: null }],
		],
		"ai-disconnect": [["account-null", { ...disconnect, account: null }]],
	};
	for (const name of aiSubjectNames) {
		const kind = kindOf[name];
		const base = fixture(kind, aiSubject(name));
		for (const other of [...aiSubjectNames.map((each) => kindOf[each]), "account.connect"])
			if (other !== kind)
				add(`challenge-${kind}-signed-as-${other}`, "challenge", signed(base, { kind: other }));
		add(
			`challenge-${kind}-signed-as-account.disconnect`,
			"challenge",
			signed(base, { kind: "account.disconnect" }),
		);
		for (const [label, subject] of digests[name])
			add(
				`challenge-${kind}-digest-of-${label}`,
				"challenge",
				signed(base, { digest: jcsSha256(subject) }),
			);
		add(`challenge-${kind}-other-op`, "challenge", signed(base, { op: id.account }));
	}
	// Each member is bound through the digest: the review shows a changed record.
	for (const [name, member, value] of [
		["ai-connect", "instance", id.author],
		["ai-connect", "name", "Writing assistant"],
		["ai-connect", "flow", "transfer"],
		["ai-connect", "enablePlan", true],
		["ai-connect", "account", "other@example.test"],
		["ai-connect", "account", null],
		["ai-disconnect", "instance", id.author],
		["ai-disconnect", "name", "Writing assistant"],
		["ai-disconnect", "account", "other@example.test"],
	] as const) {
		const original = aiSubject(name);
		const label = value === null ? `${member}-null` : member;
		add(
			`stale-${name}-${label}`,
			"challenge",
			stale(fixture(kindOf[name], original), { ...original, [member]: value }),
		);
	}

	// The connect request names the instance alone: the hub sets the flow and the plan choice.
	for (const [label, change, valid] of [
		["", {}, true],
		["-flow", { flow: "hub" }, false],
		["-plan", { enablePlan: false }, false],
	] as const)
		add(
			`request-new-operation-${connectKind}${label}`,
			"request",
			{ route: "new-operation", value: { kind: connectKind, ids: [AI_INSTANCE], ...change } },
			valid,
		);

	// Creating either operation needs a confirmed admin device.
	const peer = {
		role: "device",
		known: true,
		revoked: false,
		epoch: 1,
		confirmedEpoch: 1,
		capabilities: presets.desktop,
		sidecarClaim: false,
		bootstrapDone: false,
	};
	for (const name of aiSubjectNames)
		for (const [label, change, valid] of [
			["desktop", {}, true],
			["admin-only", { capabilities: ["admin"] }, true],
			["approve-only", { capabilities: ["approve"] }, false],
			["no-admin", { capabilities: ["read", "draft", "organize", "approve"] }, false],
			["pending", { confirmedEpoch: null, capabilities: [] }, false],
			["host", { role: "host:sms" }, false],
		] as const)
			add(
				`access-new-operation-${kindOf[name]}-${label}`,
				"access",
				{ route: "new-operation", peer: { ...peer, ...change }, operation: { kind: kindOf[name] } },
				valid,
			);

	const ids = [...cases, ...aiSubjectHashes()].map((value) => String(value.id));
	if (ids.some((value) => !value.startsWith("ai-credential-") || value.startsWith("admin-")))
		throw Error("ai credential vector ids start with ai-credential-");
	if (new Set(ids).size !== ids.length) throw Error("duplicate ai credential vector id");
	return cases;
}

export const generate = (): VectorFile[] => [
	{
		path: "device-api/ai-credential.json",
		content: {
			format: "draftyak.vectors.device-api.v1",
			description:
				"Review subjects of the ai.credential-connect and ai.credential-disconnect admin kinds. subjects holds each subject's canonical JSON (jcs) and SHA-256; cases hold their schema, review, received-byte, admin.v1 challenge and new-operation request and access cases. receivedHex is the received body; padToBytes appends legal JSON whitespace to the value's JSON.",
			subjects: aiSubjectHashes(),
			cases: aiCredentialCases(),
		},
	},
];
