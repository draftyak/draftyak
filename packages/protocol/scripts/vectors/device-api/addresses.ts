import type { VectorFile } from "../../vectors.ts";
import { adminFixture, adminSubject, stale, without } from "./admin.ts";
import type { ApiCase } from "./cases.ts";

type ObjectValue = Record<string, unknown>;
const BIND = "access.bind-address-add";
const ADVERTISE = "access.advertised-addresses-set";
const schemaOf = {
	[BIND]: "AdminBindAddressSubject",
	[ADVERTISE]: "AdminAdvertisedAddressesSubject",
} as const;
const label63 = "a".repeat(63);
const name253 = [label63, label63, label63, "a".repeat(61)].join(".");

// Addresses that both kinds take.
const exact = {
	"ipv4-private": "10.0.0.5:8443",
	"ipv4-carrier-grade-nat": "100.64.0.1:8443",
	"ipv4-loopback": "127.0.0.1:8443",
	"ipv4-first": "1.0.0.0:1024",
	"ipv4-last": "223.255.255.255:65535",
	"ipv6-loopback": "[::1]:8443",
	"ipv6-first": "[100::]:1024",
	"ipv6-last": "[feff:ffff:ffff:ffff:ffff:ffff:ffff:ffff]:65535",
	"ipv6-unique-local": "[fd7a:115c:a1e0::1]:8443",
	"ipv6-no-run": "[2001:db8:1:2:3:4:5:6]:8443",
	"ipv6-one-zero-group": "[2001:db8:0:1:1:1:1:1]:8443",
	"ipv6-first-of-equal-runs": "[2001:db8::1:0:0:1]:8443",
	"ipv6-longer-second-run": "[2001:0:0:1::1]:8443",
	"ipv6-run-at-end": "[2001:db8::]:8443",
};
// Low ports and names, which only the advertised setting takes.
const advertisedOnly = {
	"port-1": "192.168.1.20:1",
	"port-1023": "192.168.1.20:1023",
	"port-1023-ipv6": "[fd7a:115c:a1e0::1]:1023",
	name: "hub.home.arpa:8443",
	"name-one-label": "hub:8443",
	"name-punycode": "xn--bcher-kva.example:8443",
	"name-label-63": `${label63}.example:8443`,
	"name-253": `${name253}:65535`,
	"name-digits-first": "1.example:8443",
	"name-hex-first": "0x1f.example:8443",
	"name-hex-letters-last": "hub.0xhub:8443",
};
// What neither takes.
const refused = {
	"ipv4-every-interface": "0.0.0.0:8443",
	"ipv4-this-network": "0.1.2.3:8443",
	"ipv4-multicast": "224.0.0.1:8443",
	"ipv4-broadcast": "255.255.255.255:8443",
	"ipv4-256": "192.168.1.256:8443",
	"ipv4-leading-zero": "192.168.1.020:8443",
	"ipv4-three-parts": "192.168.276:8443",
	"ipv4-five-parts": "192.168.1.20.1:8443",
	"ipv4-one-number": "3232235796:8443",
	"ipv4-hex": "0xc0a80114:8443",
	"ipv4-in-brackets": "[192.168.1.20]:8443",
	"ipv6-every-interface": "[::]:8443",
	"ipv6-every-interface-long": "[0:0:0:0:0:0:0:0]:8443",
	"ipv6-multicast": "[ff02::1]:8443",
	"ipv6-mapped": "[::ffff:c0a8:114]:8443",
	"ipv6-mapped-dotted": "[::ffff:192.168.1.20]:8443",
	"ipv6-mapped-every-interface": "[::ffff:0:0]:8443",
	"ipv6-compatible": "[::c0a8:114]:8443",
	"ipv6-compatible-low": "[::2]:8443",
	"ipv6-translated": "[::ffff:0:c0a8:114]:8443",
	"ipv6-nat64": "[64:ff9b::c0a8:114]:8443",
	"ipv6-nat64-local": "[64:ff9b:1::c0a8:114]:8443",
	"ipv6-reserved-run-at-start": "[::1:0:0:1]:8443",
	"ipv6-reserved-zero-first": "[0:0:0:1::]:8443",
	"ipv6-reserved-last": "[ff:ffff:ffff:ffff:ffff:ffff:ffff:ffff]:8443",
	"ipv6-zone": "[fe80::1%eth0]:8443",
	"ipv6-zone-escaped": "[fe80::1%25eth0]:8443",
	"ipv6-no-brackets": "fd7a:115c:a1e0::1:8443",
	"ipv6-upper-case": "[FD7A:115C:A1E0::1]:8443",
	"ipv6-leading-zero": "[fd7a:115c:a1e0::01]:8443",
	"ipv6-run-written-out": "[fd7a:115c:a1e0:0:0:0:0:1]:8443",
	"ipv6-run-partly-written-out": "[fd7a:115c:a1e0:0::1]:8443",
	"ipv6-second-of-equal-runs": "[2001:db8:0:0:1::1]:8443",
	"ipv6-shorter-run": "[2001::1:0:0:0:1]:8443",
	"ipv6-one-zero-group-shortened": "[2001:db8::1:1:1:1:1]:8443",
	"ipv6-two-runs-shortened": "[2001:db8::1::1]:8443",
	"ipv6-seven-groups": "[2001:db8:1:2:3:4:5]:8443",
	"ipv6-nine-groups": "[2001:db8:1:2:3:4:5:6:7]:8443",
	"name-upper-case": "Hub.home.arpa:8443",
	"name-not-ascii": "h\u00fcb.home.arpa:8443",
	"name-trailing-dot": "hub.home.arpa.:8443",
	"name-empty-label": "hub..arpa:8443",
	"name-leading-hyphen": "-hub.home.arpa:8443",
	"name-trailing-hyphen": "hub-.home.arpa:8443",
	"name-underscore": "my_hub.home.arpa:8443",
	"name-wildcard": "*.home.arpa:8443",
	"name-label-64": `${label63}a.example:8443`,
	"name-254": `${name253}a:8443`,
	"name-digits-last": "hub.20:8443",
	"name-hex-last": "hub.0x1f:8443",
	"name-hex-prefix-last": "hub.0x:8443",
	"port-missing": "192.168.1.20",
	"port-empty": "192.168.1.20:",
	"port-0": "192.168.1.20:0",
	"port-65536": "192.168.1.20:65536",
	"port-leading-zero": "192.168.1.20:08443",
	"port-plus": "192.168.1.20:+8443",
	"port-space": "192.168.1.20: 8443",
	"port-range": "192.168.1.20:8443-8450",
	"host-empty": ":8443",
	scheme: "https://192.168.1.20:8443",
	user: "owner@192.168.1.20:8443",
	path: "192.168.1.20:8443/",
	"leading-space": " 192.168.1.20:8443",
	"line-feed": "192.168.1.20:8443\n",
	empty: "",
	null: null,
	number: 8443,
	list: ["192.168.1.20:8443"],
	map: { "192.168.1.20:8443": null },
};

// Every pattern of zero groups after the first group in RFC 5952's form, written apart from the
// schemas: the first of the longest runs of at least two zero groups becomes "::".
export function zeroPatterns(): string[] {
	const groups = ["2001", "db8", "a", "b0", "c00", "d", "e1", "f"];
	const texts: string[] = [];
	for (let mask = 128; mask < 256; mask++) {
		const text = groups.map((group, bit) => (mask & (128 >> bit) ? group : "0"));
		let start = 0,
			length = 0;
		for (let from = 0; from < 8; from++) {
			let end = from;
			while (text[end] === "0") end++;
			if (end - from > length) [start, length] = [from, end - from];
		}
		const [before, after] = [text.slice(0, start), text.slice(start + length)];
		texts.push(length < 2 ? text.join(":") : `${before.join(":")}::${after.join(":")}`);
	}
	return texts.map((text) => `[${text}]:8443`);
}

export function addressCases(): ApiCase[] {
	const cases: ApiCase[] = [];
	const add = (name: string, action: string, fields: ObjectValue, valid = false): void => {
		cases.push({ id: `addresses-${name}`, action, ...fields, valid });
	};
	const schema = (name: string, schemaName: string, value: unknown, valid: boolean): void =>
		add(name, "schema", { schema: schemaName, value }, valid);
	const bind = adminSubject("bind-address"),
		advertised = adminSubject("advertised-addresses");
	const hosts = (count: number): string[] =>
		Array.from({ length: count }, (_, index) => `10.0.0.${index + 1}:8443`);

	// Each address form as the wanted value of a request and in the subject.
	for (const [forms, asBind, asAdvertised] of [
		[exact, true, true],
		[advertisedOnly, false, true],
		[refused, false, false],
	] as const)
		for (const [label, address] of Object.entries(forms)) {
			const list = { addresses: [address] };
			schema(`bind-${label}`, schemaOf[BIND], { current: [], address }, asBind);
			schema(`bind-request-${label}`, "OperationRequest", { kind: BIND, ids: [], address }, asBind);
			schema(`list-${label}`, schemaOf[ADVERTISE], { current: [], ...list }, asAdvertised);
			schema(
				`list-request-${label}`,
				"OperationRequest",
				{ kind: ADVERTISE, ids: [], ...list },
				asAdvertised,
			);
		}
	const patterns = zeroPatterns();
	for (let at = 0; at < patterns.length; at += 8)
		schema(
			`list-zero-groups-${at}`,
			schemaOf[ADVERTISE],
			{ current: [], addresses: patterns.slice(at, at + 8) },
			true,
		);

	// The rules of each record. A refused one fails as its own schema, in its review and in a
	// challenge whose review and statement both carry its digest.
	const first = "192.168.1.20:8443";
	for (const [label, kind, subject, valid] of [
		["bind-first", BIND, { ...bind, current: [] }, true],
		["bind-eighth", BIND, { ...bind, current: hosts(7) }, true],
		["bind-ninth", BIND, { ...bind, current: hosts(8) }, false],
		["bind-other-port", BIND, { current: [first], address: "192.168.1.20:9443" }, true],
		["bind-again", BIND, { current: [first], address: first }, false],
		["bind-current-repeated", BIND, { ...bind, current: [first, first] }, false],
		["bind-current-name", BIND, { ...bind, current: ["hub.home.arpa:8443"] }, false],
		["bind-current-every-interface", BIND, { ...bind, current: ["0.0.0.0:8443"] }, false],
		["bind-current-null", BIND, { ...bind, current: null }, false],
		["bind-current-string", BIND, { ...bind, current: first }, false],
		["bind-current-missing", BIND, without(bind, "current"), false],
		["bind-address-missing", BIND, without(bind, "address"), false],
		["bind-port", BIND, { ...bind, port: 8443 }, false],
		["bind-addresses", BIND, { ...bind, addresses: [first] }, false],
		["list-first", ADVERTISE, { ...advertised, current: [] }, true],
		["list-cleared", ADVERTISE, { ...advertised, addresses: [] }, true],
		["list-reordered", ADVERTISE, { current: hosts(2), addresses: hosts(2).reverse() }, true],
		["list-eight", ADVERTISE, { current: hosts(8), addresses: hosts(8).reverse() }, true],
		["list-nine", ADVERTISE, { ...advertised, addresses: hosts(9) }, false],
		["list-current-nine", ADVERTISE, { ...advertised, current: hosts(9) }, false],
		["list-unchanged", ADVERTISE, { current: hosts(2), addresses: hosts(2) }, false],
		["list-still-empty", ADVERTISE, { current: [], addresses: [] }, false],
		["list-repeated", ADVERTISE, { current: [], addresses: [first, first] }, false],
		["list-current-repeated", ADVERTISE, { ...advertised, current: [first, first] }, false],
		["list-current-null", ADVERTISE, { ...advertised, current: null }, false],
		["list-current-missing", ADVERTISE, without(advertised, "current"), false],
		["list-addresses-missing", ADVERTISE, without(advertised, "addresses"), false],
		["list-name", ADVERTISE, { ...advertised, name: "Hub" }, false],
	] as const) {
		const fixture = adminFixture(kind, subject);
		schema(`subject-${label}`, schemaOf[kind], subject, valid);
		schema(`review-${label}`, "OperationReview", fixture.review, valid);
		add(`challenge-${label}`, "challenge", fixture, valid);
	}

	// A request holds the wanted value alone, and the route's cap leaves room for the longest one.
	for (const [label, kind, value, valid] of [
		["bind-current", BIND, { address: first, current: [] }, false],
		["bind-port", BIND, { address: first, port: 8443 }, false],
		["list-cleared", ADVERTISE, { addresses: [] }, true],
		["list-nine", ADVERTISE, { addresses: hosts(9) }, false],
		["list-repeated", ADVERTISE, { addresses: [first, first] }, false],
		["list-string", ADVERTISE, { addresses: first }, false],
		["list-current", ADVERTISE, { addresses: [first], current: [] }, false],
	] as const)
		schema(`request-${label}`, "OperationRequest", { kind, ids: [], ...value }, valid);
	const longest = Array.from({ length: 8 }, (_, index) => `${index}${name253.slice(1)}:65535`);
	add(
		"new-operation-eight-longest",
		"request",
		{ route: "new-operation", value: { kind: ADVERTISE, ids: [], addresses: longest } },
		true,
	);

	// Every member, and the order of a list, is bound through the digest.
	for (const [label, kind, subject, change] of [
		["bind-current", BIND, bind, { current: [] }],
		["bind-address", BIND, bind, { address: "[fd7a:115c:a1e0::2]:8443" }],
		["bind-port", BIND, bind, { address: "[fd7a:115c:a1e0::1]:8444" }],
		["list-current", ADVERTISE, advertised, { current: [] }],
		["list-addresses", ADVERTISE, advertised, { addresses: ["hub.home.arpa:8443"] }],
		["list-order", ADVERTISE, advertised, { addresses: [first, "hub.home.arpa:8443"] }],
	] as const)
		add(
			`stale-${label}`,
			"challenge",
			stale(adminFixture(kind, subject), { ...subject, ...change }),
		);

	if (new Set(cases.map((value) => value.id)).size !== cases.length)
		throw Error("duplicate address vector id");
	return cases;
}

export const generate = (): VectorFile[] => [
	{
		path: "device-api/addresses.json",
		content: {
			format: "draftyak.vectors.device-api.v1",
			description:
				"Review subjects and requests of the access.bind-address-add and access.advertised-addresses-set admin kinds: each address form in a request and in a subject, every pattern of zero groups in RFC 5952's form, the rules of both records with their reviews and challenges, and the binding of each member through the digest.",
			cases: addressCases(),
		},
	},
];
