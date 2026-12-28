import { X509Certificate } from "node:crypto";
import { addAbortListener } from "node:events";
import type { Socket } from "node:net";
import { PublicDnsHost } from "@draftyak/protocol/tool-v1";
import { networkRefused } from "./address-facts.ts";
import type { PinnedAddress } from "./addresses.ts";

declare const testRoutesBrand: unique symbol;
/** The fake servers of a hub under test. Only the original object counts, and only until its end. */
export interface TestRoutes {
	readonly [testRoutesBrand]: true;
}
export interface TestRoute extends PinnedAddress {
	readonly port: number;
	readonly ca: string;
	readonly signal: AbortSignal;
}
interface State {
	readonly ports: ReadonlyMap<string, number>;
	readonly ca: string;
	readonly signal: AbortSignal;
}
const known = new WeakMap<object, State>();

/** What every listed host resolves to: public by all address rules, in a block without an owner. */
export const TEST_ROUTE_PIN: PinnedAddress = Object.freeze({ address: "3000::d7a1", family: 6 });

/**
 * For a hub under test, never for a product entry point. `ports` gives the loopback port of the
 * fake server that stands in for each host, `ca` the one authority of their certificates.
 */
export function createTestRoutes(options: {
	readonly ports: Readonly<Record<string, number>>;
	readonly ca: string;
	readonly signal: AbortSignal;
}): TestRoutes {
	const { signal } = options;
	const ports = new Map(Object.entries(options.ports));
	const authority = new X509Certificate(options.ca);
	if (
		!authority.ca ||
		!(signal instanceof AbortSignal) ||
		![...ports].every(
			([host, port]) =>
				PublicDnsHost.safeParse(host).success &&
				Number.isInteger(port) &&
				port > 0 &&
				port <= 65535,
		)
	)
		throw new TypeError("Invalid test routes");
	const routes = Object.freeze(Object.create(null)) as TestRoutes;
	known.set(routes, { ports, ca: authority.toString(), signal });
	return routes;
}

function stateOf(routes: unknown): State {
	const state = known.get(routes as object);
	if (!state || state.signal.aborted) throw networkRefused();
	return state;
}

export function liveTestRoutes(routes: unknown): TestRoutes {
	stateOf(routes);
	return routes as TestRoutes;
}

export function testRoute(routes: TestRoutes, host: string): TestRoute {
	const { ports, ca, signal } = stateOf(routes);
	const port = ports.get(host);
	if (port === undefined) throw networkRefused();
	return Object.freeze({ address: "127.0.0.1", family: 4, port, ca, signal });
}

/** Closes the connection when its routes end, whoever holds it by then. */
export function closeWithRoute({ signal }: TestRoute, socket: Socket): void {
	const end = addAbortListener(signal, () => socket.destroy());
	socket.once("close", () => end[Symbol.dispose]());
}
