import fc from "fast-check";
import { linkAddresses } from "../scripts/vectors/device-api/messages.ts";

const starts = Object.values(linkAddresses).filter((address) => address.length <= 100);
const pieces = [
	..."aA9.-_:/@?#%[]\\\"'^{|} ",
	..."\t\n\r\u0000\u007f\u00ad\u00e9\u3002",
	"0x",
	"10.",
	"..",
	"//",
	"::",
	":80",
	":443",
	":8443",
	"me@",
	"%2e",
	"/.",
	"/%2E",
	"?'",
	"xn--",
];

/** The address of a link with a few characters inserted, removed or replaced. */
export const changedLinkAddress: fc.Arbitrary<string> = fc
	.tuple(
		fc.constantFrom(...starts),
		fc.array(fc.tuple(fc.nat(50), fc.nat(3), fc.constantFrom(...pieces)), { maxLength: 3 }),
	)
	.map(([start, changes]) =>
		changes.reduce(
			(address, [at, removed, piece]) => address.slice(0, at) + piece + address.slice(at + removed),
			start,
		),
	);
