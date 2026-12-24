import { AI_HTTP_PROFILES } from "../../../src/manifest/ai-http.ts";
import type { VectorFile } from "../../vectors.ts";
import { SNAPSHOT_IDS } from "../snapshot.ts";
import { adminFixture, adminSubject, stale, without } from "./admin.ts";
import type { ApiCase } from "./cases.ts";

type ObjectValue = Record<string, unknown>;
const id = SNAPSHOT_IDS;
const PIN = "security.pin-change";
const LOOSEN = "policy.routing-loosen";
const AUTO_DRAFT = "policy.auto-draft-enable";
const schemaOf = {
	[PIN]: "AdminPinChangeSubject",
	[LOOSEN]: "AdminRoutingLoosenSubject",
	[AUTO_DRAFT]: "AdminAutoDraftEnableSubject",
} as const;
const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const https = "https://api.example.test";

// What both policy kinds say about the provider instance and where its endpoint leads.
const instance = {
	instance: id.candidate,
	providerName: "Drafting assistant",
	profile: "messages-api-v1",
	endpoint: `${https}/v1/messages`,
	disclosureVersion: 1,
};
export const channels = ["email", "chat"] as const;
type Loosened = "local-network" | "cloud-no-train" | "cloud" | "cloud-consumer-plan";
type Automatic = "local" | "cloud-no-train";
// Each destination that a kind takes, with an endpoint and what an email account's owner confirms
// for it, transcribed apart from the schemas. A chat account's owner always confirms both. The
// consumer plan has the profile of a provider that the owner signs in to.
const loosened: Readonly<Record<Loosened, readonly [string, readonly string[], string?]>> = {
	"local-network": ["http://192.168.1.20:8000/v1/messages", []],
	"cloud-no-train": [`${https}/v1/messages`, []],
	cloud: [`${https}/v1/chat/completions`, []],
	"cloud-consumer-plan": [`${https}/v1/responses`, ["training-off"], "responses-plan-v1"],
};
const automatic: Readonly<Record<Automatic, string>> = {
	local: "http://127.0.0.1:11434/v1/messages",
	"cloud-no-train": `${https}/v1/messages`,
};
export function loosenSubject(
	channel: (typeof channels)[number] = "email",
	destination: Loosened = "cloud-no-train",
): ObjectValue {
	const [endpoint, needed, profile = instance.profile] = loosened[destination];
	return {
		...adminSubject(channel),
		...instance,
		profile,
		endpoint,
		destination,
		training: "no-train",
		acknowledgements: channel === "chat" ? ["training-off", "provider-named"] : needed,
	};
}
export function autoDraftSubject(
	channel: (typeof channels)[number] = "email",
	destination: Automatic = "cloud-no-train",
): ObjectValue {
	return {
		...adminSubject(channel),
		...instance,
		endpoint: automatic[destination],
		destination,
	};
}

// An endpoint in its one form.
export const endpoints: Readonly<Record<string, string>> = {
	root: `${https}/`,
	port: `${https}:8443/v1`,
	"port-65535": `${https}:65535/v1`,
	"https-port-80": `${https}:80/v1`,
	"http-port-443": "http://api.example.test:443/v1",
	loopback: "http://127.0.0.1:1234/v1/chat/completions",
	localhost: "http://localhost:8080/api/chat",
	lan: "http://192.168.1.20:8000/v1/chat/completions",
	"ipv4-highest": "http://223.255.255.255/v1",
	"ipv6-loopback": "http://[::1]:11434/api/chat",
	"ipv6-in-full": "http://[2001:2:3:4:5:6:7:8]/v1",
	"label-starts-with-digit": "http://3090box:11434/v1",
	"label-63": `https://${"a".repeat(63)}.example/v1`,
	"name-253": `https://${"a.".repeat(125)}abc/v1`,
	punycode: "https://xn--bcher-kva.example/v1",
	"path-characters": `${https}/-._~!$&'()*+,;=:@/A0`,
	"path-empty-segment": `${https}//v1`,
	"path-three-dots": `${https}/.../v1`,
	"path-leading-dot": `${https}/.v1/..v1/v1..`,
	"2048": `${https}/`.padEnd(2048, "a"),
};
// What could carry a key, name another host or be written another way.
const refusedEndpoints = {
	empty: "",
	"2049": `${https}/`.padEnd(2049, "a"),
	null: null,
	list: [`${https}/v1`],
	"no-scheme": "api.example.test/v1",
	"scheme-relative": "//api.example.test/v1",
	"scheme-upper-case": "HTTPS://api.example.test/v1",
	"scheme-ftp": "ftp://api.example.test/v1",
	"scheme-websocket": "wss://api.example.test/v1",
	"one-slash": "https:/api.example.test/v1",
	"three-slashes": "https:///api.example.test/v1",
	"no-path": https,
	userinfo: "https://owner@api.example.test/v1",
	"userinfo-password": "https://owner:DYTEST-key@api.example.test/v1",
	"userinfo-empty": "https://@api.example.test/v1",
	query: `${https}/v1?key=DYTEST-key`,
	"query-empty": `${https}/v1?`,
	"query-without-path": `${https}?key=DYTEST-key`,
	fragment: `${https}/v1#DYTEST-key`,
	"fragment-empty": `${https}/v1#`,
	"port-standard-https": `${https}:443/v1`,
	"port-standard-http": "http://api.example.test:80/v1",
	"port-empty": `${https}:/v1`,
	"port-0": `${https}:0/v1`,
	"port-65536": `${https}:65536/v1`,
	"port-leading-zero": `${https}:08443/v1`,
	"port-sign": `${https}:+8443/v1`,
	"two-ports": `${https}:80:443/v1`,
	"ipv4-every-interface": "http://0.0.0.0/v1",
	"ipv4-multicast": "http://224.0.0.1/v1",
	"ipv4-shorthand": "http://127.1/v1",
	"ipv4-as-number": "http://2130706433/v1",
	"ipv4-octal": "http://0177.0.0.1/v1",
	"ipv4-hex-last-label": "http://api.0x7f/v1",
	"ipv6-every-interface": "http://[::]/v1",
	"ipv6-multicast": "http://[ff02::1]/v1",
	"ipv6-upper-case": "http://[FD7A::1]/v1",
	"ipv6-dotted": "http://[::ffff:127.0.0.1]/v1",
	"ipv6-zone": "http://[fe80::1%25eth0]/v1",
	"ipv6-text-after-bracket": "http://[::1]x/v1",
	"host-upper-case": "https://API.example.test/v1",
	"host-trailing-dot": "https://api.example.test./v1",
	"host-empty-label": "https://api..example.test/v1",
	"host-underscore": "http://my_host/v1",
	"host-escape": "https://api%2eexample.test/v1",
	"host-accented": "https://b\u00fccher.example/v1",
	"host-fullwidth-dot": "https://api\uff0eexample.test/v1",
	"host-backslash": "https://api.example.test\\@other.test/v1",
	"path-dot": `${https}/./v1`,
	"path-dot-dot": `${https}/v1/../v2`,
	"path-last-dot": `${https}/v1/.`,
	"path-last-dot-dot": `${https}/v1/..`,
	"path-escape": `${https}/v1%2fmessages`,
	"path-escaped-dots": `${https}/v1/%2e%2e/v2`,
	"path-backslash": `${https}/v1\\messages`,
	"path-space": `${https}/v1/chat completions`,
	"path-braces": `${https}/{version}/messages`,
	"path-accented": `${https}/v1/\u00e9`,
	"leading-space": ` ${https}/v1`,
	"trailing-space": `${https}/v1 `,
	"trailing-line-feed": `${https}/v1\n`,
	"line-feed-in-host": "https://api.example\n.test/v1",
	"tab-in-scheme": "ht\ttps://api.example.test/v1",
};

export function policyCases(): ApiCase[] {
	const cases: ApiCase[] = [];
	const add = (name: string, action: string, fields: ObjectValue, valid = false): void => {
		cases.push({ id: `policy-${name}`, action, ...fields, valid });
	};
	const schema = (name: string, schemaName: string, value: unknown, valid: boolean): void =>
		add(name, "schema", { schema: schemaName, value }, valid);
	type Kind = keyof typeof schemaOf;
	const form = (label: string, kind: Kind, value: unknown, valid: boolean): void =>
		schema(`subject-${label}`, schemaOf[kind], value, valid);
	// Also in a challenge whose review and statement both carry the subject's digest, so only the
	// subject's own rules decide.
	const subject = (label: string, kind: Kind, value: unknown, valid: boolean): void => {
		form(label, kind, value, valid);
		add(`challenge-${label}`, "challenge", adminFixture(kind, value), valid);
	};
	// A changed member is another valid record, whose digest the first record's statement lacks.
	const bound = (label: string, kind: Kind, value: ObjectValue, change: ObjectValue): void => {
		const changed = { ...value, ...change };
		form(`changed-${label}`, kind, changed, true);
		add(`stale-${label}`, "challenge", stale(adminFixture(kind, value), changed));
	};

	// The PIN change: whose PIN and which version of it, and nothing of a PIN itself.
	const pin = adminSubject("pin-change");
	for (const [label, change] of [
		["pin-second-version", { pinVersion: 2 }],
		["pin-last-version", { pinVersion: MAX_SAFE - 1 }],
	] as const)
		subject(label, PIN, { ...pin, ...change }, true);
	for (const member of Object.keys(pin))
		subject(`pin-missing-${member}`, PIN, without(pin, member), false);
	for (const member of ["pin", "newPin", "currentPin", "secret", "pinSha256", "length", "device"])
		subject(`pin-extra-${member}`, PIN, { ...pin, [member]: "246810" }, false);
	for (const [label, change] of [
		["scope-upper-case", { scope: "PIN" }],
		["scope-backup", { scope: "backup" }],
		["scope-null", { scope: null }],
		["scope-map", { scope: { pin: null } }],
		["owner-lower-case", { ownerUserId: id.author.toLowerCase() }],
		["owner-null", { ownerUserId: null }],
		["owner-list", { ownerUserId: [id.author] }],
		["version-zero", { pinVersion: 0 }],
		["version-negative", { pinVersion: -1 }],
		["version-fraction", { pinVersion: 1.5 }],
		["version-max-safe", { pinVersion: MAX_SAFE }],
		["version-unsafe", { pinVersion: 2 ** 53 }],
		["version-string", { pinVersion: "1" }],
		["version-null", { pinVersion: null }],
	] as const)
		subject(`pin-${label}`, PIN, { ...pin, ...change }, false);
	subject("pin-positional", PIN, Object.values(pin), false);
	subject("pin-bare", PIN, "pin", false);
	bound("pin-owner", PIN, pin, { ownerUserId: id.device });
	bound("pin-version", PIN, pin, { pinVersion: 2 });

	// Both policy kinds on both kinds of account, for each destination a kind takes.
	for (const channel of channels) {
		for (const destination of Object.keys(loosened) as Loosened[])
			subject(
				`loosen-${channel}-${destination}`,
				LOOSEN,
				loosenSubject(channel, destination),
				true,
			);
		for (const destination of Object.keys(automatic) as Automatic[])
			subject(
				`auto-draft-${channel}-${destination}`,
				AUTO_DRAFT,
				autoDraftSubject(channel, destination),
				true,
			);
	}
	for (const [name, kind, base, others] of [
		["loosen-email", LOOSEN, loosenSubject(), { address: "other@example.test" }],
		[
			"loosen-chat",
			LOOSEN,
			loosenSubject("chat"),
			{ teamId: "T0123ABCE", selfUserId: "U0123ABCE" },
		],
		["auto-draft-email", AUTO_DRAFT, autoDraftSubject(), { address: "other@example.test" }],
		[
			"auto-draft-chat",
			AUTO_DRAFT,
			autoDraftSubject("chat"),
			{ teamId: null, selfUserId: "U0123ABCE" },
		],
	] as const) {
		for (const member of Object.keys(base))
			form(`${name}-missing-${member}`, kind, without(base, member), false);
		for (const member of ["pin", "secret", "apiKey", "token", "credential", "model", "ownerUserId"])
			form(`${name}-extra-${member}`, kind, { ...base, [member]: "DYTEST-key" }, false);
		form(`${name}-positional`, kind, Object.values(base), false);
		// Neither kind takes a provider that the owner signs in to as a cloud that doesn't train.
		for (const profile of AI_HTTP_PROFILES)
			form(
				`${name}-profile-${profile}`,
				kind,
				{ ...base, profile },
				profile !== "responses-plan-v1",
			);
		for (const [label, change] of [
			["name-64", { providerName: "x".repeat(64) }],
			["name-unicode", { providerName: "B\u00fcro \u6771\u4eac" }],
			["disclosure-max-safe", { disclosureVersion: MAX_SAFE }],
		] as const)
			form(`${name}-${label}`, kind, { ...base, ...change }, true);
		for (const [label, change] of [
			["channel-sms", { channel: "sms" }],
			["channel-map", { channel: { [base.channel as string]: null } }],
			["account-lower-case", { account: id.account.toLowerCase() }],
			["alias-upper-case", { alias: "Mail-1" }],
			["created-negative", { createdAt: -1 }],
			["created-string", { createdAt: "0" }],
			["instance-lower-case", { instance: id.candidate.toLowerCase() }],
			["instance-null", { instance: null }],
			["name-empty", { providerName: "" }],
			["name-65", { providerName: "x".repeat(65) }],
			["name-trailing-space", { providerName: "Provider " }],
			["name-line-feed", { providerName: "Pro\nvider" }],
			["name-hidden", { providerName: "Pro\u200bvider" }],
			["name-bidi-override", { providerName: "Pro\u202evider" }],
			["name-null", { providerName: null }],
			["profile-unknown", { profile: "messages-api-v2" }],
			["profile-upper-case", { profile: "MESSAGES-API-V1" }],
			["profile-map", { profile: { "messages-api-v1": null } }],
			["profile-null", { profile: null }],
			["disclosure-zero", { disclosureVersion: 0 }],
			["disclosure-fraction", { disclosureVersion: 1.5 }],
			["disclosure-unsafe", { disclosureVersion: 2 ** 53 }],
			["disclosure-string", { disclosureVersion: "1" }],
			["disclosure-null", { disclosureVersion: null }],
			["destination-mcp-client", { destination: "mcp-client" }],
			["destination-cloud-tool", { destination: "cloud-tool" }],
			["destination-upper-case", { destination: "CLOUD-NO-TRAIN" }],
			["destination-map", { destination: { "cloud-no-train": null } }],
			["destination-null", { destination: null }],
			// Only the scheme is wrong: the same endpoint with https passes.
			["cloud-without-tls", { endpoint: "http://api.example.test/v1/messages" }],
			["cloud-without-tls-loopback", { endpoint: "http://127.0.0.1:11434/v1/messages" }],
			["endpoint-userinfo", { endpoint: "https://owner:DYTEST-key@api.example.test/v1" }],
			["endpoint-query", { endpoint: `${https}/v1?key=DYTEST-key` }],
		] as const)
			form(`${name}-${label}`, kind, { ...base, ...change }, false);
		// A consent may name a provider by its address alone. Drafting by itself may not.
		form(`${name}-destination-cloud`, kind, { ...base, destination: "cloud" }, kind === LOOSEN);
		for (const [member, value] of Object.entries(
			base.channel === "email"
				? { address: "owner@Example.test" }
				: { teamId: "T 1", selfUserId: "U 1" },
		))
			form(`${name}-wrong-${member}`, kind, { ...base, [member]: value }, false);
		for (const [member, value] of Object.entries({
			account: id.author,
			alias: "other-1",
			createdAt: (base.createdAt as number) + 1,
			instance: id.op,
			providerName: "Writing assistant",
			profile: "responses-api-v1",
			endpoint: `${https}:8443/v1/messages`,
			disclosureVersion: 2,
			...others,
		}))
			bound(`${name}-${member}`, kind, base, { [member]: value });
	}

	// An email account in a chat account's form, and the other way round.
	for (const [name, kind, email, chat] of [
		["loosen", LOOSEN, loosenSubject(), loosenSubject("chat")],
		["auto-draft", AUTO_DRAFT, autoDraftSubject(), autoDraftSubject("chat")],
	] as const) {
		subject(`${name}-email-as-chat`, kind, { ...email, channel: "chat" }, false);
		subject(`${name}-chat-as-email`, kind, { ...chat, channel: "email" }, false);
		subject(`${name}-email-with-team`, kind, { ...email, teamId: null }, false);
		subject(`${name}-chat-with-address`, kind, { ...chat, address: "owner@example.test" }, false);
		subject(`${name}-chat-no-team`, kind, { ...chat, teamId: null }, true);
	}

	// The four destinations of a consent, each with exactly what the owner confirms for it.
	for (const channel of channels)
		for (const destination of Object.keys(loosened) as Loosened[]) {
			const base = loosenSubject(channel, destination);
			const needed = String(base.acknowledgements);
			for (const [label, acknowledgements] of [
				["none", []],
				["training-off", ["training-off"]],
				["provider-named", ["provider-named"]],
				["both", ["training-off", "provider-named"]],
				["both-reversed", ["provider-named", "training-off"]],
				["training-off-twice", ["training-off", "training-off"]],
				["provider-named-twice", ["provider-named", "provider-named"]],
			] as const)
				subject(
					`loosen-${channel}-${destination}-acknowledged-${label}`,
					LOOSEN,
					{ ...base, acknowledgements },
					acknowledgements.join() === needed,
				);
		}
	// A provider that the owner signs in to is always a consumer plan. A consumer plan may have
	// another profile, because that destination only asks for more.
	for (const channel of channels)
		for (const destination of Object.keys(loosened) as Loosened[]) {
			const isPlan = destination === "cloud-consumer-plan";
			for (const profile of AI_HTTP_PROFILES)
				if ((profile === "responses-plan-v1") !== isPlan)
					subject(
						`loosen-${channel}-${destination}-profile-${profile}`,
						LOOSEN,
						{ ...loosenSubject(channel, destination), profile },
						isPlan,
					);
		}
	const plan = loosenSubject("chat", "cloud-consumer-plan");
	for (const [label, change] of [
		["acknowledged-null", { acknowledgements: null }],
		["acknowledged-string", { acknowledgements: "training-off,provider-named" }],
		["acknowledged-one-string", { acknowledgements: ["training-off,provider-named"] }],
		["acknowledged-unknown", { acknowledgements: ["training-off", "provider-named", "cost"] }],
		["acknowledged-upper-case", { acknowledgements: ["TRAINING-OFF", "provider-named"] }],
		["acknowledged-map", { acknowledgements: [{ "training-off": null }, "provider-named"] }],
		["acknowledged-flags", { acknowledgements: { "training-off": true, "provider-named": true } }],
		["training-may-train", { training: "may-train" }],
		["training-upper-case", { training: "NO-TRAIN" }],
		["training-null", { training: null }],
		["training-true", { training: true }],
		["without-tls", { endpoint: "http://api.example.test/v1/messages" }],
		["destination-local", { destination: "local" }],
	] as const)
		subject(`loosen-plan-${label}`, LOOSEN, { ...plan, ...change }, false);
	const network = loosenSubject("email", "local-network");
	subject("loosen-network-tls", LOOSEN, { ...network, endpoint: `${https}/v1` }, true);
	subject("loosen-network-as-local", LOOSEN, { ...network, destination: "local" }, false);
	bound("loosen-email-destination", LOOSEN, loosenSubject(), { destination: "local-network" });
	bound("loosen-chat-destination", LOOSEN, loosenSubject("chat"), { destination: "cloud" });
	bound("loosen-email-acknowledgements", LOOSEN, loosenSubject(), {
		destination: "cloud-consumer-plan",
		acknowledgements: ["training-off"],
	});
	for (const channel of channels) {
		const cloud = loosenSubject(channel, "cloud");
		const plain = { ...cloud, endpoint: "http://api.example.test/v1/chat/completions" };
		subject(`loosen-${channel}-destination-cloud-without-tls`, LOOSEN, plain, false);
		subject(
			`loosen-${channel}-cloud-may-train`,
			LOOSEN,
			{ ...cloud, training: "may-train" },
			false,
		);
	}

	// Drafting by itself takes only loopback or a cloud that doesn't train, and no consent's members.
	const local = autoDraftSubject("email", "local");
	subject("auto-draft-local-tls", AUTO_DRAFT, { ...local, endpoint: `${https}/v1` }, true);
	for (const [label, change] of [
		["network", { destination: "local-network" }],
		["plan", { destination: "cloud-consumer-plan", endpoint: `${https}/v1` }],
		["training", { training: "no-train" }],
		["acknowledgements", { acknowledgements: [] }],
	] as const)
		subject(`auto-draft-${label}`, AUTO_DRAFT, { ...local, ...change }, false);
	bound("auto-draft-destination", AUTO_DRAFT, autoDraftSubject(), { destination: "local" });
	subject("loosen-as-auto-draft", AUTO_DRAFT, loosenSubject(), false);
	subject("auto-draft-as-loosen", LOOSEN, autoDraftSubject(), false);

	// The endpoint's one form, where either scheme may stand.
	for (const [forms, valid] of [
		[endpoints, true],
		[refusedEndpoints, false],
	] as const)
		for (const [label, endpoint] of Object.entries(forms))
			schema(`endpoint-${label}`, schemaOf[LOOSEN], { ...network, endpoint }, valid);

	// A review names the account and the instance each in its own place, and never one id twice.
	const swapped = loosenSubject();
	bound("loosen-swapped-ids", LOOSEN, swapped, {
		account: swapped.instance,
		instance: swapped.account,
	});
	for (const [name, kind, base] of [
		["loosen", LOOSEN, loosenSubject()],
		["auto-draft", AUTO_DRAFT, autoDraftSubject()],
	] as const)
		subject(`${name}-instance-as-account`, kind, { ...base, instance: base.account }, false);
	for (const kind of [LOOSEN, AUTO_DRAFT]) {
		const { review } = adminFixture(kind);
		const text = JSON.stringify(review);
		for (const [label, received, valid] of [
			["integral", text.replace('"disclosureVersion":1', '"disclosureVersion":1.0'), true],
			["repeated-member", text.replace('"instance":', '"instance":null,"instance":'), false],
		] as const)
			add(
				`${kind}-received-${label}`,
				"response",
				{ route: "operation-review", receivedHex: Buffer.from(received).toString("hex") },
				valid,
			);
	}
	add(
		"pin-received-integral",
		"response",
		{
			route: "operation-review",
			receivedHex: Buffer.from(
				JSON.stringify(adminFixture(PIN).review).replace('"pinVersion":1', '"pinVersion":1e0'),
			).toString("hex"),
		},
		true,
	);

	// A request names the account and then the instance, or nothing for the PIN, and no wanted value.
	const ids = [id.account, id.candidate];
	for (const kind of [LOOSEN, AUTO_DRAFT])
		for (const [label, change, valid] of [
			["exact", {}, true],
			["no-ids", { ids: [] }, false],
			["account-alone", { ids: [id.account] }, false],
			["three", { ids: [...ids, id.op] }, false],
			["twice-the-same", { ids: [id.account, id.account] }, false],
			["instance-lower-case", { ids: [id.account, id.candidate.toLowerCase()] }, false],
			["instance-null", { ids: [id.account, null] }, false],
			["ids-by-name", { ids: { account: id.account, instance: id.candidate } }, false],
			["destination", { destination: "cloud-no-train" }, false],
			["endpoint", { endpoint: `${https}/v1` }, false],
			["training", { training: "no-train" }, false],
			["acknowledgements", { acknowledgements: [] }, false],
			["pin", { pin: "123456" }, false],
		] as const)
			schema(`request-${kind}-${label}`, "OperationRequest", { kind, ids, ...change }, valid);
	for (const [label, change, valid] of [
		["exact", {}, true],
		["ids", { ids: [id.author] }, false],
		["ids-missing", { ids: undefined }, false],
		["ids-null", { ids: null }, false],
		["pin", { pin: "246810" }, false],
		["new-pin", { newPin: "246810" }, false],
		["secret", { secret: "246810" }, false],
		["pin-as-id", { ids: ["246810"] }, false],
		["pin-version", { pinVersion: 1 }, false],
	] as const) {
		const request = { kind: PIN, ids: [], ...change };
		const value = request.ids === undefined ? without(request, "ids") : request;
		schema(`request-pin-${label}`, "OperationRequest", value, valid);
	}
	for (const [kind, named] of [
		[LOOSEN, ids],
		[AUTO_DRAFT, ids],
		[PIN, []],
	] as const)
		add(
			`new-operation-${kind}`,
			"request",
			{ route: "new-operation", value: { kind, ids: named } },
			true,
		);

	if (new Set(cases.map((value) => value.id)).size !== cases.length)
		throw Error("duplicate policy vector id");
	return cases;
}

export const generate = (): VectorFile[] => [
	{
		path: "device-api/policy.json",
		content: {
			format: "draftyak.vectors.device-api.v1",
			description:
				"Review subjects and requests of the security.pin-change, policy.routing-loosen and policy.auto-draft-enable admin kinds: every member and rule of each record with its review and challenge, each destination and acknowledgement list on an email and a chat account, the endpoint's one form, and the binding of each member through the digest. Every PIN and key is synthetic.",
			cases: policyCases(),
		},
	},
];
