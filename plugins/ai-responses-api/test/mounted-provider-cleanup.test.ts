import { afterEach, expect, it, vi } from "vitest";
import { mountedProvider } from "./helpers.ts";

type Serve = (
	entry: unknown,
	options: { host: { transport: { start(): Promise<void> } } },
) => { close(): Promise<void> };

const { closeHost, serve } = vi.hoisted(() => ({
	closeHost: vi.fn(),
	serve: vi.fn<Serve>(),
}));

vi.mock("@draftyak/sdk", () => ({ memoryHost: () => ({ close: closeHost }), serve }));
vi.mock("../src/plugin.ts", () => ({ createPlugin: () => ({}) }));

afterEach(() => vi.resetAllMocks());

it("closes the fixture host when starting the plugin throws", async () => {
	const failure = new Error("Synthetic startup failure");
	serve.mockImplementationOnce(() => {
		throw failure;
	});
	const check = vi.fn();

	await expect(mountedProvider(vi.fn(), check)).rejects.toBe(failure);

	expect(check).not.toHaveBeenCalled();
	expect(closeHost).toHaveBeenCalledTimes(1);
});

it("closes the fixture host when closing the plugin rejects", async () => {
	const failure = new Error("Synthetic shutdown failure");
	const close = vi.fn().mockRejectedValue(failure);
	serve.mockImplementationOnce((_entry, { host }) => {
		void host.transport.start();
		return { close };
	});
	const check = vi.fn();

	await expect(mountedProvider(vi.fn(), check)).rejects.toBe(failure);

	expect(check).toHaveBeenCalledOnce();
	expect(close).toHaveBeenCalledOnce();
	expect(closeHost).toHaveBeenCalledOnce();
});
