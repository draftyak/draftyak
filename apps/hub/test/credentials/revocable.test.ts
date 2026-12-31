import { afterEach, describe, expect, it } from "vitest";
import { CredentialKindRegistry } from "../../src/credentials/registry.ts";
import {
	CREDENTIAL_REFRESH_TIMEOUT_MS,
	type CredentialBinding,
	CredentialError,
	CredentialRefreshError,
	type CredentialUse,
	type CredentialValue,
	type CredentialVault,
} from "../../src/credentials/vault.ts";
import type { TimerClock } from "../../src/kernel/clock.ts";
import { newId } from "../../src/kernel/ids.ts";
import type { SqlTransaction } from "../../src/store/store.ts";
import {
	canary,
	cleanupFixtures,
	deferred,
	type ExampleValue,
	example,
	exampleKind,
	exampleKinds,
	exampleValue,
	fakeClock,
	gmail,
	slack,
	slackValue,
	token,
	type VaultFixture,
	vaultFixture,
} from "./helpers.ts";

afterEach(cleanupFixtures);
const MINUTE = 60_000;
const live = (): AbortSignal => new AbortController().signal;
const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const read = (
	vault: CredentialVault,
	reference: string,
	owner: CredentialBinding,
	signal: AbortSignal = live(),
) =>
	vault.withRevocableCredential(reference, owner, { signal }, async (value, state) => ({
		value,
		state,
	}));
async function clocked() {
	const time = fakeClock(),
		{ kinds } = exampleKinds(),
		f = await vaultFixture({ clock: time.clock, credentialKinds: kinds });
	return { ...time, f };
}
/** Starts a due read whose refresh waits for the test, so the credential's lock stays held. */
async function refreshing(f: VaultFixture, reference: string, owner: CredentialBinding) {
	const started = deferred<CredentialUse>(),
		gate = deferred<CredentialValue>();
	const caller = f.vault
		.withCredential(
			reference,
			owner,
			{
				requestClass: "read",
				refresh: (_, context) => {
					started.resolve(context);
					return gate.promise;
				},
			},
			(value) => value,
		)
		.catch((error: unknown) => error);
	return { caller, gate, context: await started.promise };
}
/** Starts a read that goes on using the value until the test lets it finish. */
async function using(f: VaultFixture, reference: string, owner: CredentialBinding) {
	const started = deferred<CredentialUse>(),
		gate = deferred<string>();
	const result = f.vault
		.withCredential(reference, owner, { requestClass: "read" }, (_, context) => {
			started.resolve(context);
			return gate.promise;
		})
		.catch((error: unknown) => error);
	return { result, gate, signal: (await started.promise).signal };
}

describe("revocable credential reads", () => {
	it("reads an active value that is already due without refreshing it", async () => {
		const { f, state } = await clocked();
		for (const [owner, value] of [
			[gmail(), token(state.wall - 1)],
			[example(), exampleValue(state.wall - 1)],
		] as const) {
			const reference = f.create(owner, value),
				audited = f.actions().length;
			await expect(read(f.vault, reference, owner)).resolves.toEqual({ value, state: "active" });
			expect(f.row(reference)).toMatchObject({ status: "active", generation: 1 });
			expect(f.actions()).toHaveLength(audited);
		}
	});
	it("reads the value an interrupted refresh kept", async () => {
		const { f, state, advance } = await clocked();
		const entries = (
			[
				[slack(), slackValue(state.wall)],
				[example(), exampleValue(state.wall)],
			] as const
		).map(([owner, value]) => ({ owner, value, reference: f.create(owner, value) }));
		for (const { owner, value, reference } of entries) {
			const pending = await refreshing(f, reference, owner);
			advance(CREDENTIAL_REFRESH_TIMEOUT_MS);
			expect(await pending.caller).toBeInstanceOf(CredentialError);
			expect(f.row(reference)).toMatchObject({ status: "refreshing", generation: 2 });
			await expect(read(f.vault, reference, owner)).resolves.toEqual({ value, state: "kept" });
		}
		const reopened = f.open(f.reopen());
		for (const { owner, value, reference } of entries)
			await expect(read(reopened, reference, owner)).resolves.toEqual({ value, state: "kept" });
	});
	it("reads no value for a row without one", async () => {
		const { f } = await clocked(),
			owner = example();
		const references = (["empty", "revoke", "disconnect", "delete"] as const).map((change) => {
			const reference = f.create(owner, exampleValue());
			if (change === "empty")
				f.raw((tx) => {
					tx.run(
						"UPDATE main.credentials SET generation=generation+1,status='refreshing',value=NULL WHERE id=?",
						[reference],
					);
				});
			else f.store.write((tx) => f.vault.invalidateInTransaction(tx, reference, owner, change));
			return reference;
		});
		for (const reference of references)
			await expect(read(f.vault, reference, owner)).resolves.toEqual({
				value: null,
				state: "none",
			});
		let uses = 0;
		const count = async () => {
			uses++;
		};
		const [first] = references as [string];
		await expect(
			f.vault.withRevocableCredential(newId(), owner, { signal: live() }, count),
		).rejects.toThrow(CredentialError);
		await expect(
			f.vault.withRevocableCredential(first, example(), { signal: live() }, count),
		).rejects.toThrow(CredentialError);
		f.store.write((tx) => f.vault.purgeInTransaction(tx, first, owner));
		await expect(
			f.vault.withRevocableCredential(first, owner, { signal: live() }, count),
		).rejects.toThrow(CredentialError);
		expect(uses).toBe(0);
	});
	it("waits for a running refresh and reads what it installed", async () => {
		const { f, state } = await clocked(),
			owner = example(),
			reference = f.create(owner, exampleValue(state.wall)),
			rotated = exampleValue(state.wall + 60 * MINUTE),
			pending = await refreshing(f, reference, owner);
		let settled = false;
		const reading = read(f.vault, reference, owner).then((result) => {
			settled = true;
			return result;
		});
		await turn();
		expect(settled).toBe(false);
		pending.gate.resolve(rotated);
		expect(await pending.caller).toEqual(rotated);
		await expect(reading).resolves.toEqual({ value: rotated, state: "active" });
		expect(f.row(reference)).toMatchObject({ status: "active", generation: 2 });
	});
	it("holds the credential's lock until its callback settles", async () => {
		const { f, state } = await clocked(),
			owner = example(),
			current = exampleValue(state.wall),
			reference = f.create(owner, current),
			rotated = exampleValue(state.wall + 60 * MINUTE),
			entered = deferred<void>(),
			release = deferred<void>(),
			order: string[] = [];
		const reading = f.vault.withRevocableCredential(
			reference,
			owner,
			{ signal: live() },
			async (value, kind) => {
				order.push("callback");
				entered.resolve();
				await release.promise;
				order.push("settled");
				return [value, kind];
			},
		);
		await entered.promise;
		const due = f.vault.withCredential(
			reference,
			owner,
			{
				requestClass: "read",
				refresh: async () => {
					order.push("refresh");
					return rotated;
				},
			},
			(value) => value,
		);
		await turn();
		expect(order).toEqual(["callback"]);
		release.resolve();
		await expect(reading).resolves.toEqual([current, "active"]);
		await expect(due).resolves.toEqual(rotated);
		expect(order).toEqual(["callback", "settled", "refresh"]);
	});
	it("lets its signal end only the wait for the lock", async () => {
		const { f } = await clocked(),
			owner = example(),
			value = exampleValue(),
			reference = f.create(owner, value);
		let calls = 0;
		const aborted = new AbortController();
		aborted.abort();
		await expect(
			f.vault.withRevocableCredential(reference, owner, { signal: aborted.signal }, async () => {
				calls++;
			}),
		).rejects.toThrow(CredentialError);
		const entered = deferred<void>(),
			release = deferred<void>();
		const holding = f.vault.withRevocableCredential(
			reference,
			owner,
			{ signal: live() },
			async () => {
				entered.resolve();
				await release.promise;
				return "DYTEST first";
			},
		);
		await entered.promise;
		const waiting = new AbortController();
		const waiter = f.vault.withRevocableCredential(
			reference,
			owner,
			{ signal: waiting.signal },
			async () => {
				calls++;
				return "DYTEST late";
			},
		);
		await turn();
		waiting.abort();
		await expect(waiter).rejects.toThrow(CredentialError);
		release.resolve();
		await expect(holding).resolves.toBe("DYTEST first");
		expect(calls).toBe(0);
		const started = new AbortController(),
			inside = deferred<void>(),
			finish = deferred<void>();
		const running = f.vault.withRevocableCredential(
			reference,
			owner,
			{ signal: started.signal },
			async (current, kind) => {
				inside.resolve();
				await finish.promise;
				return [current, kind];
			},
		);
		await inside.promise;
		started.abort();
		await turn();
		finish.resolve();
		await expect(running).resolves.toEqual([value, "active"]);
	});
	it("is not failed by a restore after a temporary refresh failure", async () => {
		const { f, state } = await clocked(),
			owner = example(),
			current = exampleValue(state.wall),
			reference = f.create(owner, current),
			pending = await refreshing(f, reference, owner);
		let uses = 0;
		const waiter = f.vault
			.withCredential(reference, owner, { requestClass: "read" }, () => {
				uses++;
			})
			.catch((error: unknown) => error);
		const reading = read(f.vault, reference, owner);
		await turn();
		pending.gate.reject(new CredentialRefreshError("temporary"));
		expect(await pending.caller).toBeInstanceOf(CredentialError);
		expect(await waiter).toBeInstanceOf(CredentialError);
		expect(uses).toBe(0);
		await expect(reading).resolves.toEqual({ value: current, state: "active" });
		expect(f.row(reference)).toMatchObject({ status: "active", generation: 3 });
	});
	it("is not ended by a revoke while it waits and reads none", async () => {
		const { f, state } = await clocked(),
			owner = example(),
			reference = f.create(owner, exampleValue(state.wall)),
			pending = await refreshing(f, reference, owner);
		const reading = read(f.vault, reference, owner);
		await turn();
		f.store.write((tx) => f.vault.invalidateInTransaction(tx, reference, owner, "revoke"));
		expect(await pending.caller).toBeInstanceOf(CredentialError);
		await expect(reading).resolves.toEqual({ value: null, state: "none" });
		expect(f.row(reference)).toMatchObject({ status: "revoked", value: null });
	});
	it("refuses when the master key is destroyed while it waits", async () => {
		const { f } = await clocked(),
			owner = example(),
			reference = f.create(owner, exampleValue()),
			entered = deferred<void>(),
			release = deferred<void>();
		// A revoked row has no value to open, so only the key check after the wait can refuse.
		f.store.write((tx) => f.vault.invalidateInTransaction(tx, reference, owner, "revoke"));
		const holding = f.vault.withRevocableCredential(
			reference,
			owner,
			{ signal: live() },
			async () => {
				entered.resolve();
				await release.promise;
				return "DYTEST held";
			},
		);
		await entered.promise;
		let calls = 0,
			settled = false;
		const waiting = f.vault
			.withRevocableCredential(reference, owner, { signal: live() }, async (value, state) => {
				calls++;
				return { value, state };
			})
			.catch((error: unknown) => error)
			.finally(() => {
				settled = true;
			});
		await turn();
		expect(settled).toBe(false);
		f.key.destroy();
		release.resolve();
		await expect(holding).resolves.toBe("DYTEST held");
		const failure = await waiting;
		expect(failure).toBeInstanceOf(CredentialError);
		expect(failure).toMatchObject({
			message: "Credential unavailable",
			code: "CREDENTIAL_UNAVAILABLE",
		});
		expect(calls).toBe(0);
		await expect(read(f.vault, reference, owner)).rejects.toThrow(CredentialError);
	});
	it("refuses without waiting for the lock when the master key is already destroyed", async () => {
		const { f } = await clocked(),
			owner = example(),
			reference = f.create(owner, exampleValue()),
			entered = deferred<void>(),
			release = deferred<void>();
		const holding = f.vault.withRevocableCredential(
			reference,
			owner,
			{ signal: live() },
			async () => {
				entered.resolve();
				await release.promise;
				return "DYTEST held";
			},
		);
		await entered.promise;
		f.key.destroy();
		let calls = 0,
			settled = false;
		const refused = f.vault
			.withRevocableCredential(reference, owner, { signal: live() }, async () => {
				calls++;
			})
			.catch((error: unknown) => error)
			.finally(() => {
				settled = true;
			});
		await turn();
		// The lock is still held, so only a refusal before the wait can have settled the read.
		expect(settled).toBe(true);
		release.resolve();
		await expect(holding).resolves.toBe("DYTEST held");
		const failure = await refused;
		expect(failure).toBeInstanceOf(CredentialError);
		expect(failure).toMatchObject({
			message: "Credential unavailable",
			code: "CREDENTIAL_UNAVAILABLE",
		});
		expect(calls).toBe(0);
	});
	it("ends its wait on destroy and refuses an unregistered kind, malformed options or callback", async () => {
		const { f } = await clocked(),
			owner = example(),
			reference = f.create(owner, exampleValue()),
			entered = deferred<void>(),
			release = deferred<void>();
		let calls = 0;
		const count = async () => {
			calls++;
		};
		const holding = f.vault.withRevocableCredential(
			reference,
			owner,
			{ signal: live() },
			async () => {
				entered.resolve();
				await release.promise;
				return "DYTEST held";
			},
		);
		await entered.promise;
		const destroyed = f.open(),
			drained = f.open();
		const waits = [destroyed, drained].map((vault) =>
			vault.withRevocableCredential(reference, owner, { signal: live() }, count),
		);
		await turn();
		destroyed.destroy();
		const draining = drained.drain();
		for (const wait of waits) await expect(wait).rejects.toThrow(CredentialError);
		await expect(draining).resolves.toBeUndefined();
		release.resolve();
		await expect(holding).resolves.toBe("DYTEST held");
		const signal = live();
		const refused: [string, () => Promise<unknown>][] = [
			[
				"an unregistered kind",
				() =>
					f.vault.withRevocableCredential(
						reference,
						example(owner.ownerId, "other-kind"),
						{ signal },
						count,
					),
			],
			["no signal", () => f.vault.withRevocableCredential(reference, owner, {} as never, count)],
			[
				"an extra option",
				() =>
					f.vault.withRevocableCredential(
						reference,
						owner,
						{ signal, extra: true } as never,
						count,
					),
			],
			[
				"a fake signal",
				() =>
					f.vault.withRevocableCredential(
						reference,
						owner,
						{ signal: Object.create(AbortSignal.prototype) },
						count,
					),
			],
			[
				"proxied options",
				() => f.vault.withRevocableCredential(reference, owner, new Proxy({ signal }, {}), count),
			],
			[
				"a malformed reference",
				() => f.vault.withRevocableCredential("DYTEST", owner, { signal }, count),
			],
			[
				"a callback that is not a function",
				() => f.vault.withRevocableCredential(reference, owner, { signal }, "DYTEST" as never),
			],
			[
				"a destroyed facade",
				() => destroyed.withRevocableCredential(reference, owner, { signal }, count),
			],
		];
		for (const [name, call] of refused) await expect(call(), name).rejects.toThrow(CredentialError);
		expect(calls).toBe(0);
	});
	it("gives its callback a signal that only a destroy aborts", async () => {
		const { f } = await clocked(),
			owner = example(),
			reference = f.create(owner, exampleValue()),
			replacement = exampleValue(),
			vault = f.open(),
			caller = new AbortController(),
			entered = deferred<AbortSignal>();
		// Like a call to a provider that never answers: only its signal ends it.
		const hanging = vault.withRevocableCredential(
			reference,
			owner,
			{ signal: caller.signal },
			(_, state, signal) =>
				new Promise<string>((resolve) => {
					entered.resolve(signal);
					signal.addEventListener("abort", () => resolve(`DYTEST ended ${state}`), { once: true });
				}),
		);
		const signal = await entered.promise;
		expect(signal).toBeInstanceOf(AbortSignal);
		let settled = false;
		const next = read(f.vault, reference, owner).finally(() => {
			settled = true;
		});
		caller.abort();
		f.store.write((tx) => f.vault.replaceInTransaction(tx, reference, owner, replacement));
		await turn();
		expect(signal.aborted).toBe(false);
		expect(settled).toBe(false);
		vault.destroy();
		expect(signal.aborted).toBe(true);
		await expect(hanging).resolves.toBe("DYTEST ended active");
		await expect(next).resolves.toEqual({ value: replacement, state: "active" });
	});
	it("has a drain abort its running callback's signal and wait until the callback settles", async () => {
		const { f } = await clocked(),
			owner = example(),
			reference = f.create(owner, exampleValue()),
			entered = deferred<AbortSignal>(),
			aborted = deferred<void>(),
			release = deferred<void>(),
			order: string[] = [];
		const running = f.vault.withRevocableCredential(
			reference,
			owner,
			{ signal: live() },
			async (_, __, signal) => {
				entered.resolve(signal);
				signal.addEventListener("abort", () => aborted.resolve(), { once: true });
				await aborted.promise;
				order.push("aborted");
				await release.promise;
				order.push("settled");
				return "DYTEST done";
			},
		);
		expect(await entered.promise).toBeInstanceOf(AbortSignal);
		const draining = f.vault.drain().then(() => {
			order.push("drained");
		});
		await turn();
		expect(order).toEqual(["aborted"]);
		release.resolve();
		await draining;
		expect(order).toEqual(["aborted", "settled", "drained"]);
		await expect(running).resolves.toBe("DYTEST done");
	});
	it("turns a callback failure into CredentialError", async () => {
		const { f } = await clocked(),
			owner = example(),
			reference = f.create(owner, exampleValue());
		for (const fail of [
			async () => {
				throw new Error(canary());
			},
			() => {
				throw new Error(canary());
			},
		]) {
			const failure = await f.vault
				.withRevocableCredential(reference, owner, { signal: live() }, fail as never)
				.catch((error: unknown) => error);
			expect(failure).toBeInstanceOf(CredentialError);
			expect(failure).toMatchObject({ message: "Credential unavailable" });
			expect(failure).not.toHaveProperty("cause");
		}
		await expect(read(f.vault, reference, owner)).resolves.toMatchObject({ state: "active" });
	});
});

describe("refresh currentness", () => {
	const check =
		(f: VaultFixture, context: unknown, vault: CredentialVault = f.vault) =>
		() =>
			f.store.write((tx) => vault.assertRefreshCurrentInTransaction(tx, context as CredentialUse));
	it("passes inside a running refresh for that refresh's context", async () => {
		const { f, state } = await clocked();
		for (const [owner, current, rotated] of [
			[gmail(), token(state.wall), token(state.wall + 60 * MINUTE)],
			[example(), exampleValue(state.wall), exampleValue(state.wall + 60 * MINUTE)],
		] as const) {
			const reference = f.create(owner, current);
			let checks = 0;
			await expect(
				f.vault.withCredential(
					reference,
					owner,
					{
						requestClass: "read",
						refresh: async (_, context) => {
							check(f, context)();
							checks++;
							return rotated;
						},
					},
					(value, use) => [value, use.generation],
				),
			).resolves.toEqual([rotated, 2]);
			expect(checks).toBe(1);
		}
	});
	it("refuses once the refresh is no longer current", async () => {
		const { f, state, advance } = await clocked(),
			owner = example();
		const timed = f.create(owner, exampleValue(state.wall)),
			expiring = await refreshing(f, timed, owner);
		expect(check(f, expiring.context)).not.toThrow();
		for (const generation of [expiring.context.generation + 1, expiring.context.generation - 1])
			expect(check(f, { ...expiring.context, generation })).toThrow(CredentialError);
		advance(CREDENTIAL_REFRESH_TIMEOUT_MS);
		expect(await expiring.caller).toBeInstanceOf(CredentialError);
		expect(f.row(timed)).toMatchObject({ status: "refreshing", generation: 2 });
		expect(check(f, expiring.context)).toThrow(CredentialError);
		const revoked = f.create(owner, exampleValue(state.wall)),
			revoking = await refreshing(f, revoked, owner);
		expect(check(f, revoking.context)).not.toThrow();
		f.store.write((tx) => f.vault.invalidateInTransaction(tx, revoked, owner, "revoke"));
		expect(check(f, revoking.context)).toThrow(CredentialError);
		expect(await revoking.caller).toBeInstanceOf(CredentialError);
		const active = f.create(owner, exampleValue());
		let checked = false;
		await f.vault.withCredential(active, owner, { requestClass: "read" }, (_, use) => {
			expect(check(f, use)).toThrow(CredentialError);
			checked = true;
		});
		expect(checked).toBe(true);
	});
	it("refuses when the provider answers after the adapter gave up", async () => {
		const time = fakeClock(),
			f = await vaultFixture({ clock: time.clock, credentialKinds: exampleKinds().kinds }),
			owner = example(),
			reference = f.create(owner, exampleValue(time.state.wall)),
			started = deferred<CredentialUse>(),
			answer = deferred<CredentialValue>();
		const reading = f.vault
			.withCredential(
				reference,
				owner,
				{
					requestClass: "read",
					refresh: async (_, context) => {
						started.resolve(context);
						const limit = time.clock.after(10_000, context.signal).then(() => {
							throw new Error(canary());
						});
						return await Promise.race([answer.promise, limit]);
					},
				},
				() => "unsafe",
			)
			.catch((error: unknown) => error);
		const context = await started.promise,
			saving = answer.promise.then(check(f, context));
		expect(check(f, context)).not.toThrow();
		time.advance(10_000);
		expect(await reading).toBeInstanceOf(CredentialError);
		// The row alone still looks like the running refresh.
		expect(f.row(reference)).toMatchObject({
			status: "refreshing",
			generation: context.generation,
		});
		time.advance(2_000);
		answer.resolve(exampleValue(time.state.wall + 60 * MINUTE));
		await expect(saving).rejects.toThrow(CredentialError);
		expect(context.signal.aborted).toBe(true);
	});
	it("refuses once the vault has refused the refreshed value", async () => {
		const { f, state } = await clocked(),
			owner = example(),
			reference = f.create(owner, exampleValue(state.wall));
		let context: CredentialUse | undefined;
		await expect(
			f.vault.withCredential(
				reference,
				owner,
				{
					requestClass: "read",
					refresh: async (_, current) => {
						context = current;
						check(f, current)();
						return exampleValue(state.wall);
					},
				},
				() => "unsafe",
			),
		).rejects.toThrow(CredentialError);
		expect(f.row(reference)).toMatchObject({
			status: "refreshing",
			generation: context?.generation,
		});
		expect(check(f, context)).toThrow(CredentialError);
	});
	it("refuses a forged context, a foreign transaction or a locked vault", async () => {
		const { f, state } = await clocked(),
			owner = example(),
			reference = f.create(owner, exampleValue(state.wall)),
			pending = await refreshing(f, reference, owner),
			{ context } = pending;
		const forged: unknown[] = [
			{ ...context, extra: true },
			{ ...context, signal: Object.create(AbortSignal.prototype) },
			new Proxy(context, {}),
			{ ...context, binding: { ...context.binding, kind: "Example" } },
			{ ...context, binding: example(owner.ownerId, "other-kind") },
			{ ...context, reference: "DYTEST" },
		];
		for (const candidate of forged) expect(check(f, candidate)).toThrow(CredentialError);
		expect(check(f, context, f.open(f.store, undefined, null))).toThrow(CredentialError);
		expect(check(f, context)).not.toThrow();
		// The other store holds a matching refreshing row, so only the transaction check refuses.
		const foreign = await vaultFixture();
		foreign.raw((tx) => {
			tx.run(
				"INSERT INTO main.credentials(id,owner_kind,owner_id,kind,generation,status,value) VALUES(?,?,?,?,?,'refreshing',NULL)",
				[reference, owner.ownerKind, owner.ownerId, owner.kind, context.generation],
			);
		});
		expect(foreign.row(reference)).toMatchObject({
			...f.row(reference),
			status: "refreshing",
			value: null,
		});
		expect(() =>
			foreign.store.write((tx) => f.vault.assertRefreshCurrentInTransaction(tx, context)),
		).toThrow(CredentialError);
		let ended: SqlTransaction | undefined;
		f.store.write((tx) => {
			ended = tx;
		});
		expect(() =>
			f.vault.assertRefreshCurrentInTransaction(ended as SqlTransaction, context),
		).toThrow(CredentialError);
		const destroyed = f.open();
		destroyed.destroy();
		expect(check(f, context, destroyed)).toThrow(CredentialError);
		expect(check(f, context)).not.toThrow();
		f.key.destroy();
		expect(check(f, context)).toThrow(CredentialError);
		pending.gate.resolve(exampleValue(state.wall + 60 * MINUTE));
		expect(await pending.caller).toBeInstanceOf(CredentialError);
	});
});

describe("refresh start", () => {
	it.each(["built-in", "registered"] as const)(
		"calls the refresh in the same step as its last check of the caller's signal (%s kind)",
		async (which) => {
			const time = fakeClock(),
				caller = new AbortController(),
				order: string[] = [];
			let armed = false,
				wallReads = 0;
			// The first wall-clock read after arming comes before the vault's last checks of the
			// caller's signal, so an await anywhere from those checks to the refresh call lets this
			// abort run first.
			const clock: TimerClock = {
				wallMs: () => {
					if (armed && ++wallReads === 1)
						queueMicrotask(() => {
							order.push("abort");
							caller.abort();
						});
					return time.clock.wallMs();
				},
				monotonicMs: time.clock.monotonicMs,
				after: time.clock.after,
			};
			const { kinds } = exampleKinds(),
				f = await vaultFixture({ clock, credentialKinds: kinds }),
				[owner, current, rotated]: [CredentialBinding, CredentialValue, CredentialValue] =
					which === "built-in"
						? [gmail(), token(time.state.wall), token(time.state.wall + 60 * MINUTE)]
						: [
								example(),
								exampleValue(time.state.wall),
								exampleValue(time.state.wall + 60 * MINUTE),
							],
				reference = f.create(owner, current);
			let calls = 0;
			armed = true;
			const result = await f.vault
				.withCredential(
					reference,
					owner,
					{
						requestClass: "read",
						signal: caller.signal,
						refresh: async () => {
							calls++;
							order.push("refresh");
							return rotated;
						},
					},
					() => "unsafe",
				)
				.catch((error: unknown) => error);
			armed = false;
			expect(result).toBeInstanceOf(CredentialError);
			expect(calls).toBe(1);
			expect(order).toEqual(["refresh", "abort"]);
			// Until then the value of a kind whose exchange may be repeated stays active.
			const saved = () => {
				const row = f.row(reference);
				return row?.status === "active" && row.generation === 2;
			};
			for (let i = 0; i < 20 && !saved(); i++) await turn();
			expect(f.row(reference)).toMatchObject({ status: "active", generation: 2 });
			await expect(
				f.vault.withCredential(reference, owner, { requestClass: "read" }, (value) => value),
			).resolves.toEqual(rotated);
		},
	);
	it.each(["refreshDueAt", "parse"] as const)(
		"does not start the refresh when a registered kind's %s aborts the caller's signal",
		async (member) => {
			const time = fakeClock(),
				caller = new AbortController(),
				{ registration } = exampleKind(),
				kinds = new CredentialKindRegistry();
			let armed = false,
				dueCalls = 0,
				parses = 0;
			// A due read opens the value with parse and reads its refresh time, then checks the caller's
			// signal before it seals the value, which parses it again, or reads the refresh time again.
			kinds.registerCredentialKind("example-kind", {
				...registration,
				parse: (value) => {
					if (armed) parses++;
					if (armed && member === "parse") caller.abort();
					return registration.parse(value);
				},
				refreshDueAt: (value) => {
					if (armed) dueCalls++;
					if (armed && member === "refreshDueAt") caller.abort();
					return registration.refreshDueAt(value);
				},
			});
			const f = await vaultFixture({ clock: time.clock, credentialKinds: kinds }),
				owner = example(),
				reference = f.create(owner, exampleValue(time.state.wall)),
				audited = f.actions().length;
			let calls = 0,
				uses = 0;
			armed = true;
			const failure = await f.vault
				.withCredential(
					reference,
					owner,
					{
						requestClass: "read",
						signal: caller.signal,
						refresh: async () => {
							calls++;
							return exampleValue(time.state.wall + 60 * MINUTE);
						},
					},
					() => {
						uses++;
					},
				)
				.catch((error: unknown) => error);
			armed = false;
			expect(caller.signal.aborted).toBe(true);
			expect(failure).toBeInstanceOf(CredentialError);
			expect(failure).toMatchObject({
				message: "Credential unavailable",
				code: "CREDENTIAL_UNAVAILABLE",
			});
			expect(calls).toBe(0);
			expect(uses).toBe(0);
			expect(dueCalls).toBe(1);
			expect(parses).toBe(1);
			expect(f.row(reference)).toMatchObject({ status: "active", generation: 1 });
			expect(f.actions()).toHaveLength(audited);
		},
	);
	it.each([
		"refreshDueAt's second call",
		"parse's second call",
		"a getter of the parsed value",
	] as const)(
		"does not start the refresh or end a use when %s aborts the caller's signal",
		async (route) => {
			const time = fakeClock(),
				caller = new AbortController(),
				{ registration } = exampleKind(),
				kinds = new CredentialKindRegistry();
			let armed = false,
				dueCalls = 0,
				parses = 0;
			// Once a due read has checked the caller's signal, it still seals the value it keeps, which
			// runs the value's getters and parse again, and reads the refresh time a second time.
			kinds.registerCredentialKind("example-kind", {
				...registration,
				parse: (value) => {
					if (armed && route === "parse's second call" && ++parses === 2) caller.abort();
					const parsed = registration.parse(value) as ExampleValue;
					if (route !== "a getter of the parsed value") return parsed;
					return Object.freeze({
						dueAt: parsed.dueAt,
						get secret() {
							if (armed) caller.abort();
							return parsed.secret;
						},
					});
				},
				refreshDueAt: (value) => {
					if (armed && route === "refreshDueAt's second call" && ++dueCalls === 2) caller.abort();
					return registration.refreshDueAt(value);
				},
			});
			const f = await vaultFixture({ clock: time.clock, credentialKinds: kinds }),
				owner = example(),
				reference = f.create(owner, exampleValue(time.state.wall + MINUTE)),
				audited = f.actions().length,
				running = await using(f, reference, owner);
			time.advance(MINUTE);
			let calls = 0,
				uses = 0;
			armed = true;
			const failure = await f.vault
				.withCredential(
					reference,
					owner,
					{
						requestClass: "read",
						signal: caller.signal,
						refresh: async () => {
							calls++;
							return exampleValue(time.state.wall + 60 * MINUTE);
						},
					},
					() => {
						uses++;
					},
				)
				.catch((error: unknown) => error);
			armed = false;
			expect(caller.signal.aborted).toBe(true);
			expect(failure).toBeInstanceOf(CredentialError);
			expect(failure).toMatchObject({
				message: "Credential unavailable",
				code: "CREDENTIAL_UNAVAILABLE",
			});
			expect(calls).toBe(0);
			expect(uses).toBe(0);
			expect(f.row(reference)).toMatchObject({ status: "active", generation: 1 });
			expect(f.actions().map(({ action }) => action)).not.toContain("credential.refresh_started");
			expect(f.actions()).toHaveLength(audited);
			expect(running.signal.aborted).toBe(false);
			running.gate.resolve("DYTEST finished");
			expect(await running.result).toBe("DYTEST finished");
		},
	);
	it.each([
		["built-in", "aborts the caller's signal"],
		["registered", "aborts the caller's signal"],
		["registered", "destroys the caller's vault"],
	] as const)(
		"rolls back the refresh start of a %s kind when a use it ends %s",
		async (which, effect) => {
			const { f, state, advance } = await clocked(),
				caller = new AbortController(),
				[owner, current, rotated]: [CredentialBinding, CredentialValue, CredentialValue] =
					which === "built-in"
						? [gmail(), token(state.wall + MINUTE), token(state.wall + 60 * MINUTE)]
						: [
								example(),
								exampleValue(state.wall + MINUTE),
								exampleValue(state.wall + 60 * MINUTE),
							],
				reference = f.create(owner, current),
				running = await using(f, reference, owner);
			// The start of the refresh ends this use, and its abort listener runs right there.
			running.signal.addEventListener("abort", () => {
				if (effect === "aborts the caller's signal") caller.abort();
				else f.vault.destroy();
			});
			advance(MINUTE);
			const row = f.row(reference),
				audited = f.actions().length;
			let calls = 0;
			const due = (vault: CredentialVault, signal: AbortSignal) =>
				vault.withCredential(
					reference,
					owner,
					{
						requestClass: "read",
						signal,
						refresh: async () => {
							calls++;
							return rotated;
						},
					},
					(value) => value,
				);
			await expect(due(f.vault, caller.signal)).rejects.toThrow(CredentialError);
			expect(await running.result).toBeInstanceOf(CredentialError);
			expect(calls).toBe(0);
			expect(f.row(reference)).toEqual(row);
			expect(f.actions()).toHaveLength(audited);
			// The value is still in place, so the next caller can refresh it.
			await expect(due(f.open(), live())).resolves.toEqual(rotated);
			expect(calls).toBe(1);
		},
	);
});
