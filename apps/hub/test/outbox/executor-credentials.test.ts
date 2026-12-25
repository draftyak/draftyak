import { getEventListeners } from "node:events";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { CredentialRefresh, CredentialValue } from "../../src/credentials/vault.ts";
import type { SendCredentialPort } from "../../src/outbox/executor.ts";
import type { HubStore } from "../../src/store/store.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { ApprovedItem } from "./claim-fixture.ts";
import type { PortFixture } from "./claim-port-fixture.ts";

requireLoopbackNetworkGuard();
const { heads, itemRow } = await import("./claim-fixture.ts");
const {
	approved,
	attemptOf,
	claimItem,
	credential,
	credentialOf,
	portFixture,
	refused,
	renewToken,
} = await import("./claim-port-fixture.ts");
const { CredentialRefreshError } = await import("../../src/credentials/vault.ts");
const { createNativeCredentialRefresh } = await import("../../src/outbox/executor-credentials.ts");

const { signal } = new AbortController(),
	fresh = async (): Promise<CredentialValue> => credential("email", "DYTEST-next");
let p: PortFixture;
beforeAll(async () => {
	p = await portFixture();
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => p.close());

function portWith(email?: CredentialRefresh): SendCredentialPort {
	const { store, vault } = p.options;
	return createNativeCredentialRefresh({ store, vault, exchanges: email ? { email } : {} });
}
const accountOf = ({ binding }: ApprovedItem) => ({
	accountId: binding.accountId,
	kind: binding.channel,
});

describe("a token that ends before a send could be over", () => {
	it.each([-1_000, 30_000, 62_000])(
		"is exchanged once, and the claim takes the new one (%i ms left)",
		async (left) => {
			const item = await approved(p, "now", "email"),
				exchange = vi.fn(fresh),
				reference = renewToken(p, item, left),
				port = portWith(exchange);
			for (let time = 0; time < 2; time++)
				await expect(port.refresh(accountOf(item), signal)).resolves.toBeUndefined();
			expect(exchange).toHaveBeenCalledOnce();
			expect(itemRow(p.f, item.id).state).toBe("APPROVED");
			await expect(claimItem(p, item)).resolves.toMatchObject({ kind: "claimed" });
			// Created, replaced and refreshed.
			expect(attemptOf(p, item.id)).toMatchObject({
				credentialReference: reference,
				credentialGeneration: 3,
			});
		},
	);

	it.each<[string, () => Error, unknown]>([
		["for now", () => new CredentialRefreshError("temporary"), { kind: "busy", retryInMs: 15_000 }],
		[
			"for good",
			() => new CredentialRefreshError("invalid_grant"),
			{ kind: "refused", reason: "state" },
		],
		[
			"without a clear end, as that costs a mailbox nothing",
			() => new Error("DYTEST-exchange"),
			{ kind: "busy", retryInMs: 15_000 },
		],
	])("is answered as the claim would when the exchange fails %s", async (_, failure, answer) => {
		const item = await approved(p, "now", "email");
		renewToken(p, item, -1_000);
		await expect(
			portWith(() => Promise.reject(failure())).refresh(accountOf(item), signal),
		).resolves.toEqual(answer);
		expect(await refused(p, () => claimItem(p, item))).toEqual(answer);
		expect(itemRow(p.f, item.id).state).toBe("APPROVED");
	});

	it("is left to the claim when the exchange fails while a mailbox's token still lasts", async () => {
		const item = await approved(p, "now", "email");
		renewToken(p, item, 30_000);
		await expect(
			portWith(() => Promise.reject(new CredentialRefreshError("temporary"))).refresh(
				accountOf(item),
				signal,
			),
		).resolves.toBeUndefined();
		expect(await refused(p, () => claimItem(p, item))).toEqual({
			kind: "busy",
			retryInMs: 15_000,
		});
	});

	it("is lost without a clear end for a chat account, whose exchange may have used it up", async () => {
		const item = await approved(p, "now", "chat"),
			{ store, vault } = p.options,
			owner = credentialOf(item);
		store.write((tx) =>
			vault.replaceInTransaction(
				tx,
				vault.describeBindingInTransaction(tx, owner).reference,
				owner,
				{ kind: "slack-token", accessToken: "DYTEST-ending", expiresAt: Date.now() + 30_000 },
			),
		);
		const chat = () => Promise.reject(new Error("DYTEST-exchange")),
			gone = { kind: "refused", reason: "state" };
		await expect(
			createNativeCredentialRefresh({ store, vault, exchanges: { chat } }).refresh(
				accountOf(item),
				signal,
			),
		).resolves.toEqual(gone);
		expect(await refused(p, () => claimItem(p, item))).toEqual(gone);
	});

	it("is exchanged to the end once that has begun, whatever the signal says", async () => {
		const item = await approved(p, "now", "email"),
			caller = new AbortController();
		renewToken(p, item, 30_000);
		await expect(
			portWith(async (_, context) => {
				caller.abort();
				expect(context.signal.aborted).toBe(false);
				await new Promise(setImmediate);
				return fresh();
			}).refresh(accountOf(item), caller.signal),
		).resolves.toBeUndefined();
		await expect(claimItem(p, item)).resolves.toMatchObject({ kind: "claimed" });
	});

	it("is not exchanged any more if the signal comes while something else holds it", async () => {
		const item = await approved(p, "now", "email"),
			caller = new AbortController(),
			reference = renewToken(p, item, 30_000),
			held = Promise.withResolvers<void>(),
			exchange = vi.fn(fresh),
			holder = p.options.vault.withRevocableCredential(
				reference,
				credentialOf(item),
				{ signal },
				() => held.promise,
			),
			answer = portWith(exchange).refresh(accountOf(item), caller.signal);
		await new Promise(setImmediate);
		caller.abort();
		await expect(answer).resolves.toEqual({ kind: "busy", retryInMs: 15_000 });
		held.resolve();
		await holder;
		await new Promise(setImmediate);
		expect(exchange).not.toHaveBeenCalled();
		expect(getEventListeners(caller.signal, "abort")).toEqual([]);
	});

	it("is not exchanged again when another refresh was quicker", async () => {
		const item = await approved(p, "now", "email"),
			caller = new AbortController(),
			exchange = vi.fn(fresh);
		renewToken(p, item, 120_000);
		vi.spyOn(p.options.vault, "refreshStateInTransaction").mockReturnValueOnce("due");
		await expect(
			portWith(exchange).refresh(accountOf(item), caller.signal),
		).resolves.toBeUndefined();
		expect(exchange).not.toHaveBeenCalled();
		expect(getEventListeners(caller.signal, "abort")).toEqual([]);
	});

	it("waits a moment when another refresh has begun, and longer when the store fails", async () => {
		const item = await approved(p, "now", "email"),
			{ store, vault } = p.options,
			failing: CredentialRefresh = () => Promise.reject(new CredentialRefreshError("temporary")),
			account = accountOf(item);
		renewToken(p, item, -1_000);
		vi.spyOn(vault, "refreshStateInTransaction")
			.mockReturnValueOnce("due")
			.mockReturnValueOnce("running");
		await expect(portWith(failing).refresh(account, signal)).resolves.toEqual({
			kind: "busy",
			retryInMs: 1_000,
		});
		let writes = 0;
		const failingStore = {
			write: (work: Parameters<HubStore["write"]>[0]) => {
				if (writes++ > 0) throw new Error("DYTEST-store");
				return store.write(work);
			},
		} as HubStore;
		await expect(
			createNativeCredentialRefresh({
				store: failingStore,
				vault,
				exchanges: { email: failing },
			}).refresh(account, signal),
		).resolves.toEqual({ kind: "busy", retryInMs: 15_000 });
	});
});

describe("nothing is exchanged and the claim decides", () => {
	it("while the token lasts, once the signal has come, and for a channel without an exchange", async () => {
		const email = await approved(p, "now", "email"),
			chat = await approved(p, "now", "chat"),
			exchange = vi.fn(fresh),
			port = portWith(exchange);
		renewToken(p, email, 120_000);
		const before = heads(p.f);
		await port.refresh(accountOf(email), signal);
		renewToken(p, email, -1_000);
		expect(heads(p.f).audit).toBe(before.audit + 1);
		for (const answer of [
			port.refresh(accountOf(email), AbortSignal.abort()),
			portWith().refresh(accountOf(email), signal),
			port.refresh(accountOf(chat), signal),
		])
			await expect(answer).resolves.toBeUndefined();
		expect(exchange).not.toHaveBeenCalled();
		expect(heads(p.f).audit).toBe(before.audit + 1);
	});

	it("while the token is being refreshed, and when the account has none", async () => {
		const item = await approved(p, "now", "email"),
			owner = credentialOf(item),
			{ store, vault } = p.options,
			reference = renewToken(p, item, 30_000),
			answer = Promise.withResolvers<CredentialValue>(),
			exchange = vi.fn(fresh),
			running = vault.withCredential(
				reference,
				owner,
				{ requestClass: "read", refreshAheadMs: 60_000, refresh: () => answer.promise },
				() => undefined,
			),
			port = portWith(exchange);
		await vi.waitUntil(
			() => store.write((tx) => vault.refreshStateInTransaction(tx, owner, 60_000)) === "running",
		);
		await expect(port.refresh(accountOf(item), signal)).resolves.toBeUndefined();
		expect(await refused(p, () => claimItem(p, item))).toEqual({ kind: "busy", retryInMs: 1_000 });
		answer.resolve(await fresh());
		await running;
		store.write((tx) => vault.invalidateInTransaction(tx, reference, owner, "disconnect"));
		await expect(port.refresh(accountOf(item), signal)).resolves.toBeUndefined();
		expect(await refused(p, () => claimItem(p, item))).toEqual({
			kind: "refused",
			reason: "state",
		});
		expect(exchange).not.toHaveBeenCalled();
	});
});
