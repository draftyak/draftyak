import { isExactAddress } from "./addresses.ts";

// A scheme, host, optional port and path: user information, a query and a fragment, which could
// each carry a key, have no place in the form, and nor does an escape.
export const ENDPOINT: RegExp =
	/^(https?):\/\/([a-z0-9.-]+|\[[0-9a-f:]+\])(?::([0-9]+))?(\/[A-Za-z0-9._~!$&'()*+,;=:@/-]*)$/;
export function isEndpoint(text: string): boolean {
	const [, scheme, host, port, path] = ENDPOINT.exec(text) ?? [];
	const standard = scheme === "https" ? "443" : "80";
	return (
		path !== undefined &&
		port !== standard &&
		isExactAddress(`${host}:${port ?? standard}`) &&
		!path.split("/").some((segment) => segment === "." || segment === "..")
	);
}
