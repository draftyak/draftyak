import type { VectorFile } from "../../vectors.ts";
import { SNAPSHOT_IDS } from "../snapshot.ts";
import type { ApiCase } from "./cases.ts";

const home = {
	id: SNAPSHOT_IDS.op,
	address: "192.168.1.20",
	port: 8443,
	state: "listening",
	reached: true,
};
const other = {
	id: SNAPSHOT_IDS.login,
	address: "fd00::20",
	port: 8443,
	state: "address-missing",
	reached: false,
};
export const listenerValues: Readonly<Record<string, unknown>> = {
	ListenerStatus: { listeners: [home, other] },
	ListenerRemovalRequest: { id: home.id },
	ListenerRemoved: { id: home.id },
};

const canonical = [
	"1.1.1.1",
	"10.0.0.5",
	"100.64.0.7",
	"127.0.0.1",
	"223.255.255.255",
	"::1",
	"fd00::",
	"fd12:3456:789a:1:2:3:4:5",
	"2001:db8::1:0:0:1",
	"2001:db8:0:1:1:1:1:1",
	"2001:0:0:2::",
	"2001:0:0:2::3",
	"100::1",
	"fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
];
const refused = [
	["empty", ""],
	["name", "hub.example.test"],
	["localhost", "localhost"],
	["with-port", "192.168.1.20:8443"],
	["leading-zero", "192.168.1.020"],
	["three-octets", "192.168.1"],
	["one-number", "3232235796"],
	["hexadecimal", "0xc0a80114"],
	["octet-256", "192.168.1.256"],
	["every-interface", "0.0.0.0"],
	["zero-network", "0.1.2.3"],
	["multicast", "224.0.0.1"],
	["broadcast", "255.255.255.255"],
	["line-end", "192.168.1.20\n"],
	["space", " 192.168.1.20"],
	["fullwidth", "１92.168.1.20"],
	["every-interface-v6", "::"],
	["multicast-v6", "ff02::1"],
	["brackets", "[fd00::20]"],
	["zone", "fd00::20%1"],
	["prefix", "fd00::20/64"],
	["upper-case", "FD00::20"],
	["leading-zeros-v6", "fd00::0020"],
	["not-shortened", "fd00:0:0:0:0:0:0:20"],
	["shortened-later-run", "2001:db8:0:0:1::1"],
	["shortened-single-group", "2001:db8::1:1:1:1:1"],
	["nine-groups", "1:2:3:4:5:6:7:8:9"],
	["embedded", "64:ff9b::192.168.1.20"],
	["mapped", "::ffff:192.168.1.20"],
	["mapped-groups", "::ffff:c0a8:114"],
	["compatible", "::192.168.1.20"],
	["compatible-groups", "::c0a8:114"],
	["translated-groups", "64:ff9b::c0a8:114"],
	["reserved-highest", "ff::1"],
	["reserved-first-group-zero", "0:1:2:3:4:5:6:7"],
	["number", 3232235796],
	["null", null],
] as const;

export function listenerCases(): ApiCase[] {
	const listed = (label: string, listeners: unknown, valid = false): ApiCase => ({
		id: `listeners-${label}`,
		action: "response",
		route: "listener-status",
		value: { listeners },
		valid,
	});
	const removal = (label: string, value: unknown, valid = false): ApiCase => ({
		id: `listener-removal-${label}`,
		action: "request",
		route: "listener-removal",
		value,
		valid,
	});
	const eight = Array.from({ length: 9 }, (_, index) => ({
		...home,
		id: `${home.id.slice(0, -1)}${index}`,
		port: 1024 + index,
	}));
	const { reached: _, ...unreported } = home;
	return [
		listed("none", [], true),
		...canonical.map((address) => listed(`address-${address}`, [{ ...home, address }], true)),
		...refused.map(([label, address]) => listed(`address-${label}`, [{ ...home, address }])),
		...["denied", "address-missing", "in-use", "failed"].map((state) =>
			listed(`state-${state}`, [{ ...home, state }], true),
		),
		...["closed", "EADDRINUSE", ""].map((state) =>
			listed(`state-unknown-${state}`, [{ ...home, state }]),
		),
		...[1023, 1024, 65_535, 65_536].map((port) =>
			listed(`port-${port}`, [{ ...home, port }], port === 1024 || port === 65_535),
		),
		listed("port-text", [{ ...home, port: "8443" }]),
		listed("port-fraction", [{ ...home, port: 8443.5 }]),
		listed("without-reached", [unreported]),
		listed("reached-text", [{ ...home, reached: "yes" }]),
		listed("error-text", [{ ...home, error: "listen EADDRINUSE" }]),
		listed(
			"same-address-other-port",
			[home, { ...other, address: home.address, port: 8444 }],
			true,
		),
		listed("same-address-and-port", [home, { ...other, address: home.address }]),
		listed("same-id", [home, { ...other, id: home.id }]),
		listed("lower-case-id", [{ ...home, id: home.id.toLowerCase() }]),
		listed("eight", eight.slice(0, 8), true),
		listed("nine", eight),
		listed("map", { home }),
		removal("without-id", {}),
		removal("two-ids", { ids: [home.id, other.id] }),
		removal("id-list", { id: [home.id] }),
		removal("lower-case-id", { id: home.id.toLowerCase() }),
		removal("address", { address: home.address, port: home.port }),
		removal("with-pin", { id: home.id, pin: "123456" }),
		{
			id: "listener-removed-lower-case-id",
			action: "response",
			route: "listener-removal",
			value: { id: home.id.toLowerCase() },
			valid: false,
		},
	];
}

export const generate = (): VectorFile[] => [
	{
		path: "device-api/listeners.json",
		content: {
			format: "draftyak.vectors.device-api.v1",
			description:
				"The addresses an admin added for devices to connect to, whether the hub listens there, and the removal of one.",
			cases: listenerCases(),
		},
	},
];
