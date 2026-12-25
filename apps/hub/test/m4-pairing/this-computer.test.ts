import { afterEach, expect, it, vi } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";

requireLoopbackNetworkGuard();
const [{ usedOnThisComputer }, { heldPort }] = await Promise.all([
	import("../../src/identity/device-pairing/this-computer.ts"),
	import("./admin-listeners.ts"),
]);

// While it's silent, a connection is neither accepted nor refused.
const network = vi.hoisted(() => ({ silent: false }));
vi.mock("node:net", async (original) => {
	const net = await original<typeof import("node:net")>();
	const connect = (port: number, host: string) =>
		network.silent ? new net.Socket() : net.connect(port, host);
	return { ...net, connect };
});

const HOST = "127.0.0.1";
afterEach(() => {
	network.silent = false;
	vi.useRealTimers();
});

it.each([HOST, "0.0.0.0"])("finds a program that listens at %s", async (address) => {
	const { port, release } = await heldPort(address);
	expect(await usedOnThisComputer(HOST, port)).toBe(true);
	await release();
	expect(await usedOnThisComputer(HOST, port)).toBe(false);
});

it("sees an answer that came while the hub was busy for longer than the limit", async () => {
	const { port, release } = await heldPort();
	const used = usedOnThisComputer(HOST, port);
	await new Promise((resolve) => process.nextTick(resolve));
	for (const until = performance.now() + 1_000; performance.now() < until; );
	expect(await used).toBe(true);
	await release();
});

it("waits half a second for an answer, however long the system would", async () => {
	network.silent = true;
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const answer = vi.fn();
	void usedOnThisComputer(HOST, 8443).then(answer);
	await vi.advanceTimersByTimeAsync(499);
	await new Promise(setImmediate);
	expect(answer).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);
	await new Promise(setImmediate);
	expect(answer).toHaveBeenCalledExactlyOnceWith(false);
});
