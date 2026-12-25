import { isProxy } from "node:util/types";
import * as z from "zod";
import { DeviceCapability } from "../entities/device.ts";
import { canonicalize, parseStrict } from "../jcs.ts";
import { copyByteView } from "./bytes.ts";

export type FlowDirection = "request" | "response";
/** One device call of an account's connection flow. */
export interface FlowRoute<Id extends string = string> {
	readonly id: Id;
	readonly method: "POST";
	readonly path: string;
	readonly role: "device";
	readonly confirmation: "confirmed";
	readonly capability: "admin";
	readonly request: string;
	readonly requestBytes: number;
	readonly responseBytes: number;
	readonly response: string;
}
// Connecting an account is an admin op, so every call needs a confirmed admin device.
export const flowRoute = <Id extends string>(
	channel: string,
	id: Id,
	request: string,
	requestBytes: number,
	response: string,
	responseBytes: number,
): FlowRoute<Id> =>
	Object.freeze({
		id,
		method: "POST",
		path: `/device/v1/accounts/${channel}/flow/${id}`,
		role: "device",
		confirmation: "confirmed",
		capability: "admin",
		request,
		requestBytes,
		responseBytes,
		response,
	});

export interface FlowContract {
	readonly routes: readonly FlowRoute[];
	/** The schemas the routes name. */
	readonly schemas: Readonly<Record<string, z.ZodType>>;
	/** The hub's flow view, checked only as a JSON object. */
	readonly view: string;
}

const findRoute = (contract: FlowContract, routeId: unknown): FlowRoute | undefined =>
	contract.routes.find((entry) => entry.id === routeId);
const capOf = (entry: FlowRoute, direction: FlowDirection): number =>
	direction === "request" ? entry.requestBytes : entry.responseBytes;

export function checkFlowLength(
	contract: FlowContract,
	routeId: string,
	direction: FlowDirection,
	byteLength: number,
): boolean {
	const entry = findRoute(contract, routeId);
	return (
		entry !== undefined &&
		(direction === "request" || direction === "response") &&
		Number.isSafeInteger(byteLength) &&
		byteLength >= 0 &&
		byteLength <= capOf(entry, direction)
	);
}

function jsonObject(value: unknown): boolean {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const prototype: unknown = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

// The checked value, or undefined. A flow view is kept as it is: zod's record would copy it and
// drop a "__proto__" member.
function shape(
	contract: FlowContract,
	entry: FlowRoute,
	direction: FlowDirection,
	value: unknown,
): unknown {
	const name = direction === "request" ? entry.request : entry.response;
	if (name === contract.view) return jsonObject(value) ? value : undefined;
	const parsed = contract.schemas[name]?.safeParse(value);
	return parsed?.success === true ? parsed.data : undefined;
}

// Value form: the value's canonical JSON, checked as received bytes would be, so a value that
// isn't plain JSON data is refused and what passes is what the JSON holds.
export function checkFlowValue(
	contract: FlowContract,
	routeId: string,
	direction: FlowDirection,
	value: unknown,
): boolean {
	try {
		const entry = findRoute(contract, routeId);
		if (entry === undefined || (direction !== "request" && direction !== "response")) return false;
		const text = canonicalize(value);
		return (
			Buffer.byteLength(text) <= capOf(entry, direction) &&
			shape(contract, entry, direction, parseStrict(text)) !== undefined
		);
	} catch {
		return false;
	}
}

// Received form: the raw byte length is checked before anything is copied or parsed.
export function receiveFlow(
	contract: FlowContract,
	routeId: string,
	direction: FlowDirection,
	bytes: unknown,
): unknown {
	let received: Uint8Array | undefined;
	try {
		const entry = findRoute(contract, routeId);
		if (entry === undefined) return undefined;
		received = copyByteView(bytes, capOf(entry, direction));
		return received === undefined
			? undefined
			: shape(contract, entry, direction, parseStrict(received));
	} catch {
		return undefined;
	} finally {
		// The copy can hold a secret, and only this function can clear it.
		received?.fill(0);
	}
}

// The peer form of the device API's admission cases.
const Peer = z.strictObject({
	role: z.string(),
	known: z.boolean(),
	revoked: z.boolean(),
	epoch: z.int().min(0),
	confirmedEpoch: z.int().min(0).nullable(),
	capabilities: z
		.array(DeviceCapability)
		.max(DeviceCapability.options.length)
		.refine((items) => new Set(items).size === items.length),
	sidecarClaim: z.boolean(),
	bootstrapDone: z.boolean(),
});

function capabilityData(value: unknown): unknown[] | undefined {
	if (!Array.isArray(value) || isProxy(value)) return undefined;
	const length = value.length;
	if (length > DeviceCapability.options.length) return undefined;
	const result: unknown[] = [];
	for (let index = 0; index < length; index++) {
		const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
		if (descriptor === undefined || !Object.hasOwn(descriptor, "value")) return undefined;
		result.push(descriptor.value);
	}
	return result;
}

function peerData(peer: unknown): Record<string, unknown> | undefined {
	if (peer === null || typeof peer !== "object" || isProxy(peer)) return undefined;
	const data: Record<string, unknown> = Object.create(null);
	for (const name of Object.keys(peer)) {
		const descriptor = Object.getOwnPropertyDescriptor(peer, name);
		if (descriptor === undefined || !Object.hasOwn(descriptor, "value")) return undefined;
		data[name] = descriptor.value;
	}
	for (const name of Object.keys(Peer.shape)) if (!Object.hasOwn(data, name)) return undefined;
	const capabilities = capabilityData(data.capabilities);
	if (capabilities === undefined) return undefined;
	data.capabilities = capabilities;
	return data;
}

/** A known, non-revoked device confirmed in the current epoch that holds the route's capability. */
export function flowRouteAllows(contract: FlowContract, routeId: string, peer: unknown): boolean {
	try {
		const entry = findRoute(contract, routeId);
		if (entry === undefined) return false;
		const parsed = Peer.safeParse(peerData(peer));
		if (!parsed.success) return false;
		const device = parsed.data;
		if (!device.known || device.revoked || device.role !== entry.role) return false;
		if (device.confirmedEpoch !== device.epoch) return false;
		return device.capabilities.includes(entry.capability);
	} catch {
		return false;
	}
}
