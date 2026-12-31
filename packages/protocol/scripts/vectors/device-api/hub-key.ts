import { createECDH, createPrivateKey } from "node:crypto";
import { displayHubId } from "../../../src/pairing.ts";
import { signingInput } from "../../../src/sign.ts";
import { keptSignature, type TestKey, testKey } from "../../lib.ts";
import type { VectorContext, VectorFile } from "../../vectors.ts";
import { SNAPSHOT_IAT, SNAPSHOT_IDS } from "../snapshot.ts";
import { adminFixture, adminSubject, offCurveKey, signed, stale, without } from "./admin.ts";
import { type ApiCase, encoded, hubOf } from "./cases.ts";

type ObjectValue = Record<string, unknown>;
type Rotation = { oldKey: string; statement: string; signature: string };
const KIND = "security.key-rotate";
const TYP = "hub-key-rotate.v1";
const MAX_SAFE = Number.MAX_SAFE_INTEGER;

// Hub keys from fixed scalars, so that no file has to hold a private key.
function hubKey(scalar: number): TestKey {
	const d = Buffer.alloc(32, 0).fill(scalar, 31);
	const curve = createECDH("prime256v1");
	curve.setPrivateKey(d);
	const point = curve.getPublicKey();
	const key = {
		kty: "EC",
		crv: "P-256",
		d: d.toString("base64url"),
		x: point.subarray(1, 33).toString("base64url"),
		y: point.subarray(33).toString("base64url"),
	};
	const pkcs8 = createPrivateKey({ key, format: "jwk" }).export({ type: "pkcs8", format: "der" });
	return testKey({ privateKeyPkcs8: pkcs8.toString("base64url") });
}
const spki = (key: TestKey): string => key.record.publicKeySpki;
const idOf = (key: TestKey): string => hubOf(spki(key));
const [a, b, c, d, e, f] = [11, 12, 13, 14, 15, 16].map(hubKey) as [
	TestKey,
	TestKey,
	TestKey,
	TestKey,
	TestKey,
	TestKey,
];
const change = (from: TestKey, to: TestKey): ObjectValue => ({
	v: 1,
	hub: idOf(from),
	epoch: 1,
	keyUse: "identity",
	newKey: spki(to),
	iat: SNAPSHOT_IAT,
});
// A record's form alone: only the chain checks its signature.
const unsigned = (from: TestKey, to: TestKey): Rotation => ({
	oldKey: spki(from),
	statement: encoded(change(from, to)),
	signature: Buffer.alloc(64).toString("base64url"),
});

function subjectCases(): ApiCase[] {
	const cases: ApiCase[] = [];
	const subject = adminSubject("key-rotate");
	const add = (label: string, action: string, fields: ObjectValue, valid: boolean): void => {
		cases.push({ id: `hub-key-${label}`, action, ...fields, valid });
	};
	// Each subject as its schema, in a review and in a challenge, both with its own digest.
	const reviewed = (label: string, value: unknown, valid = false): void => {
		const fixture = adminFixture(KIND, value);
		add(`subject-${label}`, "schema", { schema: "AdminKeyRotateSubject", value }, valid);
		add(`review-${label}`, "response", { route: "operation-review", value: fixture.review }, valid);
		add(`challenge-${label}`, "challenge", fixture, valid);
	};
	for (const [label, value] of [
		["first-epoch", { epoch: 0 }],
		["largest-epoch", { epoch: MAX_SAFE }],
		["signing-device-alone", { devices: 1 }],
		["largest-count", { devices: MAX_SAFE }],
	] as const)
		reviewed(label, { ...subject, ...value }, true);
	for (const member of Object.keys(subject))
		reviewed(`without-${member}`, without(subject, member));
	for (const [label, value] of [
		["same-key", { newHub: subject.hub }],
		["statement-key", { keyUse: "statement" }],
		["upper-case-use", { keyUse: "IDENTITY" }],
		["object-form-use", { keyUse: { identity: null } }],
		["display-id", { hub: displayHubId(subject.hub as string) }],
		["display-new-id", { newHub: displayHubId(subject.newHub as string) }],
		["upper-case-id", { hub: "A".repeat(64) }],
		["upper-case-new-id", { newHub: "B".repeat(64) }],
		["short-id", { hub: "a".repeat(63) }],
		["long-new-id", { newHub: "b".repeat(65) }],
		["null-new-id", { newHub: null }],
		["negative-epoch", { epoch: -1 }],
		["fraction-of-an-epoch", { epoch: 1.5 }],
		["unsafe-epoch", { epoch: 2 ** 53 }],
		["text-epoch", { epoch: "1" }],
		["null-epoch", { epoch: null }],
		["no-devices", { devices: 0 }],
		["negative-count", { devices: -1 }],
		["fraction-of-a-device", { devices: 1.5 }],
		["unsafe-count", { devices: 2 ** 53 }],
		["text-count", { devices: "2" }],
		["device-list", { devices: [SNAPSHOT_IDS.device] }],
		["with-the-new-key", { newKey: spki(b) }],
		["with-a-pin", { pin: "123456" }],
		["with-a-name", { name: "DYTEST hub" }],
	] as const)
		reviewed(label, { ...subject, ...value });
	reviewed("list", Object.values(subject));

	// The request leaves the new key to the hub.
	for (const [label, value] of [
		["alone", { ids: [] }],
		["without-ids", {}],
		["with-an-id", { ids: [SNAPSHOT_IDS.device] }],
		["with-the-hub", { ids: [], hub: subject.hub }],
		["with-a-new-key", { ids: [], newKey: spki(b) }],
		["with-an-epoch", { ids: [], epoch: 1 }],
		["with-a-pin", { ids: [], pin: "123456" }],
	] as const)
		add(
			`request-${label}`,
			"request",
			{ route: "new-operation", value: { kind: KIND, ...value } },
			label === "alone",
		);

	const fixture = adminFixture(KIND);
	for (const [member, value] of [
		["hub", idOf(a)],
		["newHub", idOf(b)],
		["epoch", 2],
		["devices", 3],
	] as const)
		add(
			`challenge-other-${member}`,
			"challenge",
			stale(fixture, { ...subject, [member]: value }),
			false,
		);
	// The digests match in both, so only the statement's own hub and epoch refuse them.
	add(
		"challenge-of-another-hub",
		"challenge",
		adminFixture(KIND, { ...subject, hub: idOf(a) }),
		false,
	);
	add("challenge-of-another-epoch", "challenge", signed(fixture, { epoch: 2 }), false);
	return cases;
}

function routeCases(): ApiCase[] {
	const cases: ApiCase[] = [];
	const wire = (action: "request" | "response", label: string, value: unknown, valid = false) => {
		cases.push({
			id: `hub-key-${action === "request" ? "asked" : "answer"}-${label}`,
			action,
			route: "hub-key-rotations",
			value,
			valid,
		});
	};
	const hub = idOf(a);
	for (const [label, value] of [
		["without-hub", {}],
		["null-hub", { hub: null }],
		["upper-case-hub", { hub: hub.toUpperCase() }],
		["short-hub", { hub: hub.slice(1) }],
		["long-hub", { hub: `${hub}0` }],
		["display-id", { hub: displayHubId(hub) }],
		["public-key", { hub: spki(a) }],
		["two-hubs", { hub: [hub, idOf(b)] }],
		["with-epoch", { hub, epoch: 1 }],
		["with-limit", { hub, limit: 1 }],
	] as const)
		wire("request", label, value);
	cases.push({
		id: "hub-key-asked-duplicate-hub",
		action: "request",
		route: "hub-key-rotations",
		receivedHex: Buffer.from(`{"hub":"${hub}","hub":"${hub}"}`).toString("hex"),
		valid: false,
	});

	const chain = [unsigned(a, b), unsigned(b, c), unsigned(c, d), unsigned(d, e), unsigned(e, f)];
	const [first] = chain as [Rotation];
	const answer = { rotations: [first], more: false };
	wire("response", "none", { rotations: [], more: false }, true);
	wire("response", "none-but-more", { rotations: [], more: true });
	for (const count of [1, 2, 3, 4, 5])
		for (const more of [false, true])
			wire(
				"response",
				`${count}${more ? "-and-more" : ""}`,
				{ rotations: chain.slice(0, count), more },
				count < 4 ? !more : count === 4,
			);
	// The longest statement there is, four times over.
	const longest = {
		...first,
		statement: encoded({ ...change(a, b), epoch: MAX_SAFE, iat: MAX_SAFE }),
	};
	wire("response", "4-longest", { rotations: Array(4).fill(longest), more: true }, true);
	// The answer's form alone: the chain decides whether its records belong together.
	wire("response", "unordered", { rotations: [chain[1], chain[0]], more: false }, true);
	for (const [label, value] of [
		["without-rotations", { more: false }],
		["without-more", { rotations: [first] }],
		["null-rotations", { rotations: null, more: false }],
		["one-record", { rotations: first, more: false }],
		["null-more", { rotations: [first], more: null }],
		["text-more", { rotations: [first], more: "false" }],
		["number-more", { rotations: [first], more: 0 }],
		["with-hub", { ...answer, hub }],
		["with-total", { ...answer, total: 1 }],
	] as const)
		wire("response", label, value);
	const typed = (value: ObjectValue): ObjectValue => ({ ...first, statement: encoded(value) });
	for (const [label, record] of [
		["null", null],
		["list", Object.values(first)],
		["without-old-key", without(first, "oldKey")],
		["without-statement", without(first, "statement")],
		["without-signature", without(first, "signature")],
		["with-new-key", { ...first, newKey: spki(b) }],
		["with-sequence", { ...first, seq: 1 }],
		["old-key-as-hash", { ...first, oldKey: hub }],
		["old-key-cut", { ...first, oldKey: first.oldKey.slice(0, 121) }],
		["old-key-off-curve", { ...first, oldKey: offCurveKey }],
		["statement-object", { ...first, statement: change(a, b) }],
		["statement-empty", { ...first, statement: "" }],
		["statement-padded", { ...first, statement: `${first.statement}=` }],
		[
			"statement-spaced",
			{ ...first, statement: Buffer.from(JSON.stringify(change(a, b))).toString("base64url") },
		],
		["statement-list", typed(Object.values(change(a, b)) as unknown as ObjectValue)],
		["statement-of-a-device", { ...first, statement: deviceStatement() }],
		["statement-other-use", typed({ ...change(a, b), keyUse: "statement" })],
		["statement-other-version", typed({ ...change(a, b), v: 2 })],
		["statement-unknown-member", typed({ ...change(a, b), device: SNAPSHOT_IDS.device })],
		["statement-without-epoch", typed(without(change(a, b), "epoch"))],
		["signature-63", { ...first, signature: Buffer.alloc(63).toString("base64url") }],
		["signature-65", { ...first, signature: Buffer.alloc(65).toString("base64url") }],
		["signature-padded", { ...first, signature: `${first.signature}==` }],
		["signature-loose-bits", { ...first, signature: `${"A".repeat(85)}B` }],
	] as const)
		wire("response", `record-${label}`, { rotations: [record], more: false });
	return cases;
}
const deviceStatement = (): unknown =>
	(adminFixture(KIND).challenge as { statement: unknown }).statement;

// A signature that the file already has is kept, so the file changes only where a record does.
function signer(recorded: unknown) {
	const known = new Map<unknown, string[]>();
	const cases = (recorded as { cases?: { rotations?: unknown }[] } | undefined)?.cases ?? [];
	for (const { rotations } of cases)
		for (const record of Array.isArray(rotations) ? (rotations as (Rotation | null)[]) : [])
			if (record !== null)
				known.set(record.statement, [...(known.get(record.statement) ?? []), record.signature]);
	return (
		from: TestKey,
		to: TestKey,
		{ by = from, typ = TYP, ...changed }: ObjectValue & { by?: TestKey; typ?: string } = {},
	): Rotation => {
		const body = { ...change(from, to), ...changed };
		const input = signingInput(typ, body);
		const statement = encoded(body);
		const kept = known.get(statement)?.find((each) => keptSignature(each, input, by) === each);
		return {
			oldKey: spki(from),
			statement,
			signature: kept ?? keptSignature(undefined, input, by),
		};
	};
}
function chainCases(recorded: unknown): ApiCase[] {
	const cases: ApiCase[] = [];
	const sign = signer(recorded);
	const chain = (
		label: string,
		rotations: unknown,
		[pinned, server]: readonly [TestKey, TestKey],
		valid = false,
		device: ObjectValue = {},
	): void => {
		cases.push({
			id: `hub-key-chain-${label}`,
			action: "hub-key-chain",
			rotations,
			context: { hub: idOf(pinned), epoch: 1, server: idOf(server), ...device },
			valid,
		});
	};
	const ab = sign(a, b),
		bc = sign(b, c),
		cd = sign(c, d),
		de = sign(d, e),
		ef = sign(e, f);
	chain("one", [ab], [a, b], true);
	chain("two", [ab, bc], [a, c], true);
	chain("over-one-answer", [ab, bc, cd, de, ef], [a, f], true);
	chain("from-a-later-key", [bc, cd], [b, d], true);
	// The hub's clock may have been set back in between; the keys give the order.
	chain("clock-set-back", [ab, sign(b, c, { iat: 0 })], [a, c], true);
	chain("first-epoch", [sign(a, b, { epoch: 0 })], [a, b], true, { epoch: 0 });
	chain("largest-numbers", [sign(a, b, { epoch: MAX_SAFE, iat: MAX_SAFE })], [a, b], true, {
		epoch: MAX_SAFE,
	});

	chain("empty", [], [a, b]);
	chain("empty-at-the-same-key", [], [a, a]);
	chain("null", null, [a, b]);
	chain("one-record", ab, [a, b]);
	chain("answer", { rotations: [ab], more: false }, [a, b]);
	chain("with-null", [ab, null], [a, b]);
	chain("reversed", [bc, ab], [a, c]);
	chain("gap", [ab, cd], [a, d]);
	chain("without-the-first", [bc], [a, c]);
	chain("unknown-pin", [ab], [d, b]);
	// Each ends at a key of this hub, but not at the one that the server proved.
	chain("replayed", [ab], [a, c]);
	chain("past-the-server", [ab, bc], [a, b]);
	chain("at-the-pinned-key", [ab], [a, a]);
	chain("at-another-hub", [ab, bc], [a, f]);
	chain("key-twice", [ab, bc, sign(c, b)], [a, b]);
	chain("back-to-the-pinned-key", [ab, sign(b, a)], [a, a]);
	chain("same-key", [sign(a, a)], [a, a]);
	chain("record-twice", [ab, ab], [a, b]);

	chain("signed-by-another-key", [sign(a, b, { by: c })], [a, b]);
	chain("signed-by-the-new-key", [sign(a, b, { by: b })], [a, b]);
	chain("last-signed-by-another-key", [ab, sign(b, c, { by: a })], [a, c]);
	chain("signed-as-another-type", [sign(a, b, { typ: "admin.v1" })], [a, b]);
	chain("signature-of-another-record", [{ ...ab, signature: bc.signature }], [a, b]);
	chain("signature-of-zeros", [unsigned(a, b)], [a, b]);
	chain("new-key-exchanged", [{ ...ab, statement: sign(a, d).statement }], [a, d]);
	chain("old-key-exchanged", [{ ...ab, oldKey: spki(d) }], [d, b]);
	chain("another-old-key", [sign(d, b)], [a, b]);
	// Whole and rightly signed, but by a key that isn't the one before.
	chain("own-key-for-the-pinned-hub", [sign(d, b, { hub: idOf(a) })], [a, b]);
	chain("own-key-for-a-later-hub", [ab, sign(d, c, { hub: idOf(b) })], [a, c]);
	chain("names-another-hub", [sign(a, b, { hub: idOf(d) })], [a, b]);
	chain("names-the-new-hub", [sign(a, b, { hub: idOf(b) })], [a, b]);
	chain("last-names-the-first-hub", [ab, sign(b, c, { hub: idOf(a) })], [a, c]);
	chain("statement-key", [sign(a, b, { keyUse: "statement" })], [a, b]);
	chain("unknown-member", [sign(a, b, { more: false })], [a, b]);
	chain("record-member", [{ ...ab, newKey: spki(b) }], [a, b]);
	// Made before a restore, by the hub that a device paired with the restored one doesn't follow.
	chain("earlier-epoch", [ab], [a, b], false, { epoch: 2 });
	chain("later-epoch", [sign(a, b, { epoch: 2 })], [a, b]);
	chain("epoch-in-between", [ab, sign(b, c, { epoch: 2 })], [a, c]);

	for (const [label, device] of [
		["display-id", { hub: displayHubId(idOf(a)) }],
		["upper-case-pin", { hub: idOf(a).toUpperCase() }],
		["upper-case-server", { server: idOf(b).toUpperCase() }],
		["null-server", { server: null }],
		["null-epoch", { epoch: null }],
		["text-epoch", { epoch: "1" }],
		["extra", { device: SNAPSHOT_IDS.device }],
	] as const)
		chain(`for-${label}`, [ab], [a, b], false, device);
	return cases;
}

export const generate = (context: VectorContext): VectorFile[] => [
	{
		path: "device-api/hub-key.json",
		content: {
			format: "draftyak.vectors.device-api.v1",
			description:
				"The change of the hub's identity key: the review subject and request of security.key-rotate, the route that tells a paired device of the changes after its pin, and the chain of signed records that must lead from that pin to the key the server proved. Every key is made from a fixed scalar for these vectors alone.",
			cases: [
				...subjectCases(),
				...routeCases(),
				...chainCases(context.previous("device-api/hub-key.json")),
			],
		},
	},
];
