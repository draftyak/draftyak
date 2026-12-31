import { afterEach, expect, it, vi } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";

requireLoopbackNetworkGuard();
const { MasterKey } = await import("../../src/kernel/master-key.ts");
// Before the hub's modules load, as they keep the method that they find.
const derive = vi.spyOn(MasterKey.prototype, "derive");
const [
	{ CredentialVault },
	{ ChannelServicesError, createChannelServices },
	{ createHubLifecycle },
	{ FakeClock },
	{ MAIL_KEY, mailHub },
] = await Promise.all([
	import("../../src/credentials/vault.ts"),
	import("../../src/lifecycle/channel-services.ts"),
	import("../../src/lifecycle/state.ts"),
	import("../kernel/fake-clock.ts"),
	import("./mail-services-fixture.ts"),
]);

const WHOLE = { drafts: [false], outbox: [false] };
const ERASED = { drafts: [true], outbox: [true] };
/** Whether each key is erased that was derived for the drafts and the outbox since the last clear. */
const erased = () => {
	const of = (purpose: string) =>
		derive.mock.results
			.filter((_result, index) => derive.mock.calls[index]?.[0] === purpose)
			.map(({ value }) => (value as Buffer).every((byte) => byte === 0));
	return { drafts: of("drafts"), outbox: of("outbox") };
};

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});
async function launch() {
	const hub = await mailHub();
	cleanups.push(() => hub.remove());
	const clock = new FakeClock(hub.time.wall, 1_000);
	const lifecycle = createHubLifecycle({ clock });
	cleanups.push(() => lifecycle.stop("shutdown"));
	await lifecycle.unlock(async () => hub.session);
	/** What `erased` says at each end of a vault. */
	const vaultEnds: unknown[] = [];
	const { destroy } = CredentialVault.prototype;
	const ends = vi.spyOn(CredentialVault.prototype, "destroy");
	cleanups.push(() => ends.mockRestore());
	ends.mockImplementation(function (this: InstanceType<typeof CredentialVault>) {
		vaultEnds.push(erased());
		destroy.call(this);
	});
	derive.mockClear();
	const start = () =>
		createChannelServices({
			session: hub.session,
			masterKey: new MasterKey(Buffer.alloc(32, MAIL_KEY)),
			lifecycle,
			clock,
			channels: { chat: () => ({ wake() {}, stop() {} }) },
		});
	return { lifecycle, start, vaultEnds };
}

it("erases the keys of its drafts and its outbox at the end, after the vault's", async () => {
	const { start, vaultEnds } = await launch();
	const services = start();
	expect(erased()).toEqual(WHOLE);
	await services.close();
	expect(vaultEnds).toEqual([WHOLE]);
	expect(erased()).toEqual(ERASED);
});

it("erases them in the same order when a start fails that has built them", async () => {
	const { lifecycle, start, vaultEnds } = await launch();
	const stopping = lifecycle.stop("shutdown");
	expect(start).toThrow(new ChannelServicesError("CHANNEL_SERVICES_UNAVAILABLE"));
	expect(vaultEnds).toEqual([WHOLE]);
	expect(erased()).toEqual(ERASED);
	await stopping;
});
