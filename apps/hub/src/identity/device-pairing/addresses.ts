import { isIP } from "node:net";
import { encodePairingPayload } from "@draftyak/protocol/pairing";
import { addressFacts } from "../../plugins/broker/network/address-facts.ts";

/** One exact IP address and port that an admin chose for device connections. */
export interface DeviceBind {
	readonly id: string;
	readonly address: string;
	readonly port: number;
}

export const MAX_DEVICE_BINDS = 8;
const BINDABLE: readonly string[] = ["loopback", "private", "carrier-grade-nat", "public"];
const binds = new WeakSet<object>();

/** The `host:port` form that pairing codes and Host headers use. */
export function hostPort(address: string, port: number): string {
	return `${isIP(address) === 6 ? `[${address}]` : address}:${port}`;
}
/** The IP address and port that `hostPort` wrote. */
export function readHostPort(text: string): { readonly address: string; readonly port: number } {
	const end = text.lastIndexOf(":");
	return { address: text.slice(0, end).replace(/^\[|\]$/g, ""), port: Number(text.slice(end + 1)) };
}

/** One canonical unicast address: never every interface, a zone, a name or a mapped form. */
export function bindable(address: string, port: number): boolean {
	if (!Number.isInteger(port) || port < 1024 || port > 65_535) return false;
	try {
		const facts = addressFacts(address);
		return facts.address === address && BINDABLE.includes(facts.locality);
	} catch {
		return false;
	}
}

/** Internal to the listener record: the device listener takes only the binds made here. */
export function deviceBind(id: string, address: string, port: number): DeviceBind {
	const bind = Object.freeze({ id, address, port });
	binds.add(bind);
	return bind;
}
export function isDeviceBind(value: unknown): value is DeviceBind {
	return typeof value === "object" && value !== null && binds.has(value);
}

const portOf = (address: string): string => address.slice(address.lastIndexOf(":") + 1);
const isName = (address: string): boolean =>
	!address.startsWith("[") && isIP(address.slice(0, address.lastIndexOf(":"))) === 0;

/** The listeners where a device using this address arrives; a name reaches any on its port. */
export function listenersFor(address: string, listeners: Iterable<string>): string[] {
	const reaches = isName(address)
		? (listener: string) => portOf(listener) === portOf(address)
		: (listener: string) => listener === address;
	return [...listeners].filter(reaches);
}

/** Whether pairing codes can carry these addresses and each reaches a listener. */
export function advertisable(
	addresses: readonly string[],
	listeners: readonly string[],
	hub: { readonly hid: string; readonly hubId: string },
): boolean {
	if (addresses.some((address) => listenersFor(address, listeners).length === 0)) return false;
	const placeholder = Buffer.alloc(16).toString("base64url");
	try {
		encodePairingPayload({
			hid: hub.hid,
			addr: [...addresses],
			pid: placeholder,
			sec: placeholder,
			exp: 9_999_999_999_999,
			name: hub.hubId,
			role: "device",
		});
		return true;
	} catch {
		return false;
	}
}
