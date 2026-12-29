import { type Schema, Validator } from "@cfworker/json-schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { jsonSchemaOf } from "../scripts/export-spec.ts";
import {
	adminCases,
	adminFixture,
	adminSubject,
	stale,
} from "../scripts/vectors/device-api/admin.ts";
import {
	autoDraftSubject,
	channels,
	endpoints,
	loosenSubject,
	policyCases,
} from "../scripts/vectors/device-api/policy.ts";
import { SNAPSHOT_IDS } from "../scripts/vectors/snapshot.ts";
import * as api from "../src/device-api.ts";
import { RoutingDestination } from "../src/entities/routing.ts";
import { jcsSha256 } from "../src/hash.ts";
import { AI_HTTP_PROFILES } from "../src/manifest/ai-http.ts";

type Value = Record<string, unknown>;
const { account, author, candidate: instance, op } = SNAPSHOT_IDS;
const PIN = "security.pin-change";
const policyKinds = ["policy.routing-loosen", "policy.auto-draft-enable"] as const;
const asks = (value: unknown): boolean => api.OperationRequest.safeParse(value).success;
const loosens = (value: unknown): boolean => api.AdminRoutingLoosenSubject.safeParse(value).success;
const enables = (value: unknown): boolean =>
	api.AdminAutoDraftEnableSubject.safeParse(value).success;
const changes = (value: unknown): boolean => api.AdminPinChangeSubject.safeParse(value).success;
const check = (fixture: Value): boolean =>
	api.checkChallenge(
		fixture.challenge,
		fixture.review,
		fixture.request,
		fixture.context as { hub: string; device: string },
	);

describe("security.pin-change", () => {
	it("asks with its kind alone, and nowhere is there a place for the new PIN", () => {
		const request = { kind: PIN, ids: [] };
		const { review, challenge } = adminFixture(PIN) as { review: Value; challenge: Value };
		expect(api.OperationRequest.parse(request)).toEqual(request);
		expect(api.checkRouteResponse("operation-review", review)).toBe(true);
		expect(api.checkRouteResponse("challenge", challenge)).toBe(true);
		for (const member of ["pin", "newPin", "secret", "pinSha256", "pinVersion"]) {
			const extra = { [member]: member === "pinVersion" ? 1 : "246810" };
			expect(asks({ ...request, ...extra }), member).toBe(false);
			expect(api.checkRouteResponse("operation-review", { ...review, ...extra })).toBe(false);
			expect(api.checkRouteResponse("challenge", { ...challenge, ...extra })).toBe(false);
			const subject = { ...(review.subject as Value), ...extra };
			expect(changes(subject), member).toBe(member === "pinVersion");
		}
		expect(asks({ kind: PIN, ids: [author] }) || asks({ kind: PIN })).toBe(false);
	});
	it("replaces one version of the PIN, which still has a next one", () => {
		const subject = adminSubject("pin-change");
		const last = Number.MAX_SAFE_INTEGER - 1;
		for (const pinVersion of [1, 2, 1_000_000, last])
			expect(changes({ ...subject, pinVersion }), `${pinVersion}`).toBe(true);
		for (const pinVersion of [0, -1, 1.5, last + 1, last + 2, Number.NaN, 1n, "1", null])
			expect(changes({ ...subject, pinVersion }), `${pinVersion}`).toBe(false);
	});
});

describe("policy requests", () => {
	it.each(policyKinds)(
		"%s names the account and then the instance, and no wanted value",
		(kind) => {
			for (const ids of [
				[account, instance],
				[instance, account],
			])
				expect(api.OperationRequest.parse({ kind, ids })).toEqual({ kind, ids });
			for (const ids of [
				[],
				[account],
				[account, instance, op],
				[account, account],
				[account, instance.toLowerCase()],
				[account, null],
			])
				expect(asks({ kind, ids }), JSON.stringify(ids)).toBe(false);
			const subject = kind === "policy.routing-loosen" ? loosenSubject() : autoDraftSubject();
			for (const [member, value] of Object.entries({ ...subject, pin: "246810", secret: "x" }))
				expect(asks({ kind, ids: [account, instance], [member]: value }), member).toBe(false);
		},
	);
});

describe("policy subjects", () => {
	const names = ["training-off", "provider-named"];
	const lists = [
		[],
		...names.map((name) => [name]),
		...names.flatMap((first) => names.map((second) => [first, second])),
		["training-off", "provider-named", "provider-named"],
	];
	const forms = channels.flatMap((channel) =>
		RoutingDestination.options.flatMap((destination) =>
			["http", "https"].map((scheme) => ({
				channel,
				destination,
				endpoint: `${scheme}://api.example.test/v1`,
			})),
		),
	);
	it("hold a consent with exactly what its account and destination need, and TLS to a cloud", () => {
		const taken: string[] = [];
		for (const { channel, destination, endpoint } of forms)
			for (const acknowledgements of lists)
				if (loosens({ ...loosenSubject(channel), destination, endpoint, acknowledgements }))
					taken.push(
						`${channel} ${destination} ${endpoint.split(":")[0]} ${acknowledgements.join("+")}`,
					);
		expect(taken).toEqual([
			"email local-network http ",
			"email local-network https ",
			"email cloud-no-train https ",
			"email cloud https ",
			"email cloud-consumer-plan https training-off",
			"chat local-network http training-off+provider-named",
			"chat local-network https training-off+provider-named",
			"chat cloud-no-train https training-off+provider-named",
			"chat cloud https training-off+provider-named",
			"chat cloud-consumer-plan https training-off+provider-named",
		]);
	});
	it("let drafting by itself go only to loopback or to a cloud that doesn't train", () => {
		const taken = forms.filter(({ channel, destination, endpoint }) =>
			enables({ ...autoDraftSubject(channel), destination, endpoint }),
		);
		expect(taken.map((form) => Object.values(form).join(" "))).toEqual(
			channels.flatMap((channel) => [
				`${channel} local http://api.example.test/v1`,
				`${channel} local https://api.example.test/v1`,
				`${channel} cloud-no-train https://api.example.test/v1`,
			]),
		);
	});
	it("take a provider that the owner signs in to only as a consumer plan, with training off", () => {
		const taken: string[] = [];
		for (const { channel, destination, endpoint } of forms)
			for (const acknowledgements of lists) {
				const subject = { ...loosenSubject(channel), destination, endpoint, acknowledgements };
				if (loosens({ ...subject, profile: "responses-plan-v1" }))
					taken.push(`${channel} ${destination} ${acknowledgements.join("+")}`);
			}
		expect(taken).toEqual([
			"email cloud-consumer-plan training-off",
			"chat cloud-consumer-plan training-off+provider-named",
		]);
		for (const channel of channels)
			for (const profile of AI_HTTP_PROFILES)
				for (const destination of ["local-network", "cloud", "cloud-consumer-plan"] as const)
					expect(
						loosens({ ...loosenSubject(channel, destination), profile }),
						`${channel} ${destination} ${profile}`,
					).toBe(profile !== "responses-plan-v1" || destination === "cloud-consumer-plan");
	});
	it("never let drafting by itself use a provider that the owner signs in to", () => {
		for (const channel of channels)
			for (const profile of AI_HTTP_PROFILES)
				for (const destination of ["local", "cloud-no-train"] as const)
					expect(
						enables({ ...autoDraftSubject(channel, destination), profile }),
						`${channel} ${destination} ${profile}`,
					).toBe(profile !== "responses-plan-v1");
	});
	it("never give the account's own id as the instance", () => {
		for (const channel of channels) {
			const [loosen, enable] = [loosenSubject(channel), autoDraftSubject(channel)];
			expect(loosens(loosen) && enables(enable), channel).toBe(true);
			expect(loosens({ ...loosen, instance: loosen.account }), channel).toBe(false);
			expect(enables({ ...enable, instance: enable.account }), channel).toBe(false);
		}
	});
	it("name the account exactly as AdminAccountSubject does", () => {
		const accounts = adminCases().filter(({ schema }) => schema === "AdminAccountSubject");
		let taken = 0;
		for (const { id, value } of accounts) {
			if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
			const { channel } = value as { channel?: unknown };
			const known = channel === "chat" ? "chat" : "email";
			const { valid } = { valid: api.AdminAccountSubject.safeParse(value).success };
			const without = (subject: Value): Value =>
				Object.fromEntries(
					Object.entries(subject).filter(([member]) => !(member in adminSubject(known))),
				);
			expect(loosens({ ...without(loosenSubject(known)), ...value }), id).toBe(valid);
			expect(enables({ ...without(autoDraftSubject(known)), ...value }), id).toBe(valid);
			if (valid) taken++;
		}
		expect(taken).toBeGreaterThan(1);
		expect(accounts.length - taken).toBeGreaterThan(20);
	});
	it("bind every member that can differ, so an older statement is refused", () => {
		const provider = {
			instance: op,
			providerName: "Writing assistant",
			profile: "responses-api-v1",
			endpoint: "https://api.example.test/v2",
			disclosureVersion: 2,
		};
		const named = { account: author, alias: "other-1", createdAt: 1, ...provider };
		const email = { ...named, address: "other@example.test" };
		const chat = { ...named, teamId: null, selfUserId: "U0123ABCE" };
		for (const [kind, subject, others, fixed] of [
			[
				policyKinds[0],
				loosenSubject("email"),
				{ ...email, destination: "local-network" },
				["channel", "training", "acknowledgements"],
			],
			[
				policyKinds[0],
				loosenSubject("chat"),
				{ ...chat, destination: "local-network" },
				["channel", "training", "acknowledgements"],
			],
			[policyKinds[1], autoDraftSubject("email"), { ...email, destination: "local" }, ["channel"]],
			[policyKinds[1], autoDraftSubject("chat"), { ...chat, destination: "local" }, ["channel"]],
			[PIN, adminSubject("pin-change"), { ownerUserId: op, pinVersion: 2 }, ["scope"]],
		] as const) {
			const first = adminFixture(kind, subject);
			expect(check(first), kind).toBe(true);
			for (const [member, value] of Object.entries(others)) {
				const changed = { ...subject, [member]: value };
				expect(check(adminFixture(kind, changed)), `${kind} ${member}`).toBe(true);
				expect(jcsSha256(changed), `${kind} ${member}`).not.toBe(jcsSha256(subject));
				expect(check(stale(first, changed)), `${kind} ${member}`).toBe(false);
			}
			expect(
				Object.keys(subject)
					.filter((member) => !(member in others))
					.toSorted(),
			).toEqual([...fixed].toSorted());
		}
	});
	it("are never stricter in the exported JSON Schema, which can't state every rule", () => {
		const looser: string[] = [];
		for (const name of [
			"AdminPinChangeSubject",
			"AdminRoutingLoosenSubject",
			"AdminAutoDraftEnableSubject",
		]) {
			const schema = new Validator(
				jsonSchemaOf(api.DEVICE_API_SCHEMAS[name] as Parameters<typeof jsonSchemaOf>[0]) as Schema,
				"2020-12",
				false,
			);
			for (const { id, valid, value } of policyCases().filter((entry) => entry.schema === name)) {
				const taken = schema.validate(value).valid;
				if (valid) expect(taken, id).toBe(true);
				else if (taken) looser.push(id);
			}
		}
		expect(looser.length).toBeGreaterThan(0);
		expect(
			looser.filter(
				(id) => !/endpoint-|-acknowledged-|-name-|without-tls|-as-|loosen-.*-plan-v1/.test(id),
			),
		).toEqual([]);
	});
});

describe("an endpoint in a policy subject", () => {
	const network = loosenSubject("email", "local-network");
	const local = autoDraftSubject("email", "local");
	const accepts = (endpoint: string): boolean => {
		const taken = loosens({ ...network, endpoint });
		expect(enables({ ...local, endpoint }), endpoint).toBe(taken);
		return taken;
	};
	it("takes exactly the listed characters in its host and path", () => {
		const listed = { host: 0, path: 0 };
		for (const character of [
			...Array(0x180).keys(),
			...[0x2024, 0x2028, 0x2029, 0x3002, 0xfeff, 0xff0f, 0xff24, 0x1f511],
		].map((code) => String.fromCodePoint(code))) {
			const label = JSON.stringify(character);
			const host = /^[a-z0-9.-]$/.test(character);
			const path = /^[A-Za-z0-9]$/.test(character) || "-._~!$&'()*+,;=:@/".includes(character);
			// A slash ends the host, so what follows it is read as the path.
			expect(accepts(`https://a${character}b.test/v1`), label).toBe(host || character === "/");
			expect(accepts(`https://api.example.test/v${character}1`), label).toBe(path);
			if (host) listed.host++;
			if (path) listed.path++;
		}
		expect(listed).toEqual({ host: 38, path: 80 });
	});
	it("is what a URL parser leaves as it is, with no place for a key", () => {
		const starts = Object.values(endpoints).filter(
			(endpoint) => endpoint.length < 100 && !endpoint.includes("xn--"),
		);
		const pieces =
			"a 1 v1 - . .. / // : :80 :443 :8443 @ me@ ? # %2e % \\ _ ~ ' ( ; = [ ] http:// \u00e9 \uff41".split(
				" ",
			);
		pieces.push(" ", "\t", "\n", "\r", "\u00ad", "\u200b", "\u3002");
		const answers = { true: 0, false: 0 };
		fc.assert(
			fc.property(
				fc.constantFrom(...starts),
				fc.array(fc.tuple(fc.nat(99), fc.constantFrom(...pieces)), { maxLength: 3 }),
				(start, added) => {
					let endpoint: string = start;
					for (const [at, piece] of added)
						endpoint = endpoint.slice(0, at) + piece + endpoint.slice(at);
					const taken = accepts(endpoint);
					answers[`${taken}`]++;
					if (!taken) return;
					const url = new URL(endpoint);
					expect(url.href).toBe(endpoint);
					expect([url.username, url.password, url.search, url.hash]).toEqual(["", "", "", ""]);
				},
			),
			{ numRuns: 5_000 },
		);
		expect(answers.true).toBeGreaterThan(500);
		expect(answers.false).toBeGreaterThan(500);
	});
});
