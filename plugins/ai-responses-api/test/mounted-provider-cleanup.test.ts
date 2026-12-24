import { afterEach, expect, it, vi } from "vitest";
import { mountedProvider } from "./helpers.ts";

type StartPlugin = (
	mode: string,
	options: { host: { transport: { start(): Promise<void> } } },
) => { close(): Promise<void> };

const { closeHost, startPlugin } = vi.hoisted(() => ({
	closeHost: vi.fn(),
	startPlugin: vi.fn<StartPlugin>(),
}));

vi.mock("@draftyak/sdk", () => ({ memoryHost: () => ({ close: closeHost }) }));
vi.mock("../src/plugin.ts", () => ({ startPlugin }));

afterEach(() => vi.resetAllMocks());

it("closes the fixture host when starting the plugin throws", async () => {
	const failure = new Error("Synthetic startup failure");
	startPlugin.mockImplementationOnce(() => {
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
	startPlugin.mockImplementationOnce((_mode, { host }) => {
		void host.transport.start();
		return { close };
	});
	const check = vi.fn();

	await expect(mountedProvider(vi.fn(), check)).rejects.toBe(failure);

	expect(check).toHaveBeenCalledOnce();
	expect(close).toHaveBeenCalledOnce();
	expect(closeHost).toHaveBeenCalledOnce();
});
