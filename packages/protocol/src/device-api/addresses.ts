import * as z from "zod";
import { uniqueItems } from "../entities/fields.ts";
import { PairingPayload } from "../pairing.ts";
import { Ulid } from "../scalars.ts";

const PairingAddress = PairingPayload.shape.addr.element;
// As many as one pairing code carries.
const MAX_ADDRESSES = 8;

// The pairing grammar, with a single spelling of each address, so that a record names exactly what
// the hub opens. The reserved ::/8 is out except ::1: it holds "::", the IPv4-mapped and
// IPv4-compatible addresses and NAT64's well-known prefix.
export function isExactAddress(address: string): boolean {
	if (!PairingAddress.safeParse(address).success) return false;
	const host = address.slice(0, address.lastIndexOf(":"));
	if (!host.startsWith("[") || host === "[::1]") return true;
	const reserved = /^\[[0-9a-f]{0,2}:/.test(host);
	return !reserved && new URL(`http://${host}`).hostname === host;
}
const ExactAddress = z
	.string()
	.refine(isExactAddress, { message: "host:port in the pairing grammar, IPv6 as RFC 5952 has it" })
	.meta({ description: "host:port as pairing codes write it, IPv6 as RFC 5952 has it." });
const BindAddress = ExactAddress.refine(
	// The grammar refuses a name of digits and dots alone.
	(address) =>
		(address.startsWith("[") || /^[0-9.]+:/.test(address)) &&
		Number(address.slice(address.lastIndexOf(":") + 1)) >= 1024,
	{ message: "an IP address, not a name, and a port from 1024" },
).meta({
	description:
		"One IP address and a port from 1024 as pairing codes write them, IPv6 as RFC 5952 has it.",
});
const AdvertisedAddresses = uniqueItems(z.array(ExactAddress).max(MAX_ADDRESSES));

export interface AdminBindAddressSubject {
	readonly current: readonly string[];
	readonly address: string;
}
export const AdminBindAddressSubject: z.ZodType<AdminBindAddressSubject> = z
	.strictObject({
		current: uniqueItems(z.array(BindAddress).max(MAX_ADDRESSES - 1)),
		address: BindAddress,
	})
	.refine(({ current, address }) => !current.includes(address), {
		message: "an address that isn't added yet",
	})
	.meta({
		id: "draftyak.device-api.AdminBindAddressSubject",
		description:
			"An access.bind-address-add operation: one more address where devices may connect to the " +
			"hub, and the addresses an admin added before it, without the hub's own loopback address. " +
			"JSON Schema can't state the address form.",
	});

export interface AdminAdvertisedAddressesSubject {
	readonly current: readonly string[];
	readonly addresses: readonly string[];
}
export const AdminAdvertisedAddressesSubject: z.ZodType<AdminAdvertisedAddressesSubject> = z
	.strictObject({ current: AdvertisedAddresses, addresses: AdvertisedAddresses })
	.refine(({ current, addresses }) => current.join() !== addresses.join(), {
		message: "a change of the setting",
	})
	.meta({
		id: "draftyak.device-api.AdminAdvertisedAddressesSubject",
		description:
			"An access.advertised-addresses-set operation: the whole advertisedAddresses setting " +
			"before and after it, in the order devices try them. An empty list means that nothing is " +
			"set. JSON Schema can't state the address form.",
	});

// The wanted values, which the hub can't know; it takes the current ones from its own record.
export interface AdminBindAddressRequest {
	readonly kind: "access.bind-address-add";
	readonly ids: readonly string[];
	readonly address: string;
}
export const AdminBindAddressRequest: z.ZodObject<
	{
		kind: z.ZodLiteral<"access.bind-address-add">;
		ids: z.ZodArray<typeof Ulid>;
		address: z.ZodString;
	},
	z.core.$strict
> = z.strictObject({
	kind: z.literal("access.bind-address-add"),
	ids: z.array(Ulid).max(0),
	address: BindAddress,
});
export interface AdminAdvertisedAddressesRequest {
	readonly kind: "access.advertised-addresses-set";
	readonly ids: readonly string[];
	readonly addresses: readonly string[];
}
export const AdminAdvertisedAddressesRequest: z.ZodObject<
	{
		kind: z.ZodLiteral<"access.advertised-addresses-set">;
		ids: z.ZodArray<typeof Ulid>;
		addresses: z.ZodArray<z.ZodString>;
	},
	z.core.$strict
> = z.strictObject({
	kind: z.literal("access.advertised-addresses-set"),
	ids: z.array(Ulid).max(0),
	addresses: AdvertisedAddresses,
});
