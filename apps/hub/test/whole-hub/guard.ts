import { writeSync } from "node:fs";

type Call = (...input: unknown[]) => unknown;
const native = Reflect.get(process, "binding") as (name: string) => Record<string, unknown>;
const denied = native("uv").UV_EACCES;
const lookups = native("cares_wrap");
const { prototype: connections } = native("tcp_wrap").TCP as { readonly prototype: object };
const { prototype: queries } = lookups.ChannelWrap as { readonly prototype: object };

/** Said on stderr, where a whole hub that stays on this computer leaves nothing. */
function refuse(what: string): unknown {
	writeSync(2, `whole-hub: refused ${what}\n`);
	return denied;
}
function replace(object: object, name: string, by: (original: Call) => Call): void {
	const value = by(Reflect.get(object, name) as Call);
	Object.defineProperty(object, name, { value, writable: false, configurable: false });
}

// Below every module that opens a connection, so a hub under test can't leave this computer.
for (const name of ["connect", "connect6"])
	replace(
		connections,
		name,
		(original) =>
			function (this: unknown, ...input) {
				const [, address] = input;
				return address === "127.0.0.1" || address === "::1"
					? Reflect.apply(original, this, input)
					: refuse(String(address));
			},
	);
for (const name of ["getaddrinfo", "getnameinfo"]) replace(lookups, name, () => () => refuse(name));
for (const name of Object.getOwnPropertyNames(queries))
	if (name.startsWith("query") || name === "getHostByAddr")
		replace(queries, name, () => () => refuse(name));
