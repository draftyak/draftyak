import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import {
	CredentialKindRegistry,
	findProfileCredentialKind,
} from "../../src/credentials/registry.ts";
import {
	type CredentialBinding,
	CredentialError,
	type CredentialUse,
	type CredentialValue,
	CredentialVault,
	MAX_REFRESH_AHEAD_MS,
} from "../../src/credentials/vault.ts";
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
	holdsAny,
	keptValue,
	keyValue,
	provider,
	token,
	unsealWith,
	type VaultFixture,
	vaultFixture,
} from "./helpers.ts";

afterEach(cleanupFixtures);
const MINUTE = 60_000;
const later = (): number => Date.now() + 3_600_000;
const unused = async (): Promise<never> => {
	throw new Error("DYTEST unused");
};
const count = (f: VaultFixture): number | undefined =>
	f.store.read((db) => db.get<{ n: number }>("SELECT count(*) AS n FROM main.credentials")?.n);
const has = (
	f: VaultFixture,
	vault: CredentialVault,
	reference: string,
	owner: CredentialBinding,
): boolean => f.store.write((tx) => vault.hasCredentialInTransaction(tx, reference, owner));
/** Records the rejections the process reports unhandled while the running test lasts. */
function unhandledRejections(): () => Promise<unknown[]> {
	const found: unknown[] = [];
	const listener = (reason: unknown): void => {
		found.push(reason);
	};
	process.on("unhandledRejection", listener);
	onTestFinished(() => {
		process.off("unhandledRejection", listener);
	});
	// The process reports an unhandled rejection once the current turn of the event loop ends.
	return async () => {
		await new Promise((resolve) => setImmediate(resolve));
		return found;
	};
}

describe("registered credential kinds", () => {
	it("stores a registered kind sealed and reads it back through its parse", async () => {
		const { kinds, state } = exampleKinds(),
			f = await vaultFixture({ credentialKinds: kinds }),
			owner = example(),
			value = exampleValue(),
			{ secret } = value as unknown as ExampleValue,
			reference = f.create(owner, value);
		// Once as given and once as a read will open it.
		expect(state.parsed).toBe(2);
		expect(f.row(reference)).toMatchObject({
			owner_kind: "provider",
			owner_id: owner.ownerId,
			kind: "example-kind",
			data_class: "credentials",
			generation: 1,
			status: "active",
		});
		expect(holdsAny(f.store, f.filename, [secret])).toBe(false);
		f.store.checkpoint();
		expect(holdsAny(f.store, f.filename, [secret])).toBe(false);
		expect(unsealWith(f.key, f.row(reference)?.value as Uint8Array, reference, owner, 1)).toEqual(
			value,
		);
		const opened = await f.vault.withCredential(
			reference,
			owner,
			{ requestClass: "read" },
			(current) => current,
		);
		expect(opened).toEqual(value);
		expect(Object.isFrozen(opened)).toBe(true);
		expect(state.parsed).toBe(3);
	});
	it("refuses a value its registration's parse refuses, a promise, or one JSON cannot write", async () => {
		const unhandled = unhandledRejections();
		let next: () => unknown = () => ({ secret: canary() });
		const kinds = new CredentialKindRegistry();
		kinds.registerCredentialKind("other-kind", {
			ownerKind: "provider",
			profiles: ["messages-api-v1"],
			parse: () => next(),
			refreshDueAt: () => null,
			token: unused,
		});
		const f = await vaultFixture({ credentialKinds: kinds }),
			owner = example(newId(), "other-kind"),
			reference = f.create(owner, exampleValue()),
			row = f.row(reference),
			audited = f.actions().length;
		const refusals: [string, () => unknown][] = [
			[
				"a parse that throws",
				() => {
					throw new Error(canary());
				},
			],
			["a promise", () => Promise.resolve({ secret: canary() })],
			["a rejecting promise", () => Promise.reject(new Error(canary()))],
			["a BigInt", () => 1n],
			["a function", () => () => canary()],
			["a value over 24,576 bytes", () => ({ secret: "x".repeat(24_577) })],
		];
		for (const [name, refusal] of refusals) {
			next = refusal;
			expect(() => f.create(example(newId(), "other-kind"), exampleValue()), name).toThrow(
				CredentialError,
			);
			expect(
				() =>
					f.store.write((tx) => f.vault.replaceInTransaction(tx, reference, owner, exampleValue())),
				name,
			).toThrow(CredentialError);
			expect(count(f)).toBe(1);
			expect(f.row(reference)).toEqual(row);
			expect(f.actions()).toHaveLength(audited);
		}
		expect(await unhandled()).toEqual([]);
	});
	it("writes no value that its registration's parse would not take back from JSON", async () => {
		const time = fakeClock(),
			{ registration } = exampleKind(),
			kinds = new CredentialKindRegistry();
		let widened = false;
		// Once widened, the answer has a third member. JSON keeps it, but the same parse refuses it.
		kinds.registerCredentialKind("example-kind", {
			...registration,
			parse: (value) => {
				const parsed = registration.parse(value) as ExampleValue;
				return widened ? { ...parsed, extra: true } : parsed;
			},
		});
		const f = await vaultFixture({ clock: time.clock, credentialKinds: kinds }),
			owner = example(),
			current = exampleValue(time.state.wall),
			rotated = exampleValue(time.state.wall + 60 * MINUTE),
			reference = f.create(owner, current),
			row = f.row(reference),
			audited = f.actions().length;
		let calls = 0;
		const read = () =>
			f.vault.withCredential(
				reference,
				owner,
				{
					requestClass: "read",
					refresh: async () => {
						calls++;
						widened = true;
						return rotated;
					},
				},
				() => "unsafe",
			);
		widened = true;
		expect(() => f.create(example(), rotated), "create").toThrow(CredentialError);
		expect(
			() => f.store.write((tx) => f.vault.replaceInTransaction(tx, reference, owner, rotated)),
			"replace",
		).toThrow(CredentialError);
		// A refresh starts by writing the value it keeps.
		await expect(read(), "the kept value").rejects.toThrow(CredentialError);
		expect(calls).toBe(0);
		expect(count(f)).toBe(1);
		expect(f.row(reference)).toEqual(row);
		expect(f.actions()).toHaveLength(audited);
		widened = false;
		await expect(read(), "the refreshed value").rejects.toThrow(CredentialError);
		expect(calls).toBe(1);
		expect(keptValue(f, reference, owner)).toEqual(current);
		expect(f.actions().map(({ action }) => action)).not.toContain("credential.refreshed");
	});
	it("writes no value that JSON would not give back whole", async () => {
		const kinds = new CredentialKindRegistry(),
			given = exampleValue(),
			secret = canary();
		// parse takes back anything, so only the vault's own comparison can refuse these answers.
		let answer: unknown = { secret };
		kinds.registerCredentialKind("other-kind", {
			ownerKind: "provider",
			profiles: ["messages-api-v1"],
			parse: (value) => (value === given ? answer : value),
			refreshDueAt: () => null,
			token: unused,
		});
		const f = await vaultFixture({ credentialKinds: kinds }),
			owner = example(newId(), "other-kind"),
			reference = f.create(owner, given),
			row = f.row(reference),
			audited = f.actions().length;
		class Holder {
			readonly secret = secret;
		}
		const refused: [string, unknown][] = [
			["NaN", { secret, dueAt: Number.NaN }],
			["infinity", { secret, dueAt: Number.POSITIVE_INFINITY }],
			["an undefined member", { secret, scope: undefined }],
			["a deeper undefined member", { secret, grants: [{ scope: undefined }] }],
			["an undefined item", { secret, scopes: [undefined] }],
			["a hole in an array", { secret, scopes: new Array(1) }],
			["a named member of an array", { secret, scopes: Object.assign(["mail"], { extra: 1 }) }],
			["a hidden member", Object.defineProperty({}, "secret", { value: secret })],
			["a symbol-keyed member", { secret, [Symbol("DYTEST")]: 1 }],
			["a method", { secret, open: () => secret }],
			["a toJSON method", { secret, toJSON: () => ({ secret }) }],
			["a Date", { secret, dueAt: new Date(0) }],
			["a Map", { secret, scopes: new Map([["mail", true]]) }],
			["bytes", { secret: Buffer.from(secret) }],
			["a boxed string", { secret: Object(secret) }],
			["a class instance", new Holder()],
		];
		for (const [name, candidate] of refused) {
			answer = candidate;
			expect(() => f.create(owner, given), name).toThrow(CredentialError);
			expect(
				() => f.store.write((tx) => f.vault.replaceInTransaction(tx, reference, owner, given)),
				name,
			).toThrow(CredentialError);
			expect(count(f)).toBe(1);
			expect(f.row(reference)).toEqual(row);
			expect(f.actions()).toHaveLength(audited);
		}
		const plain = {
			secret,
			dueAt: 0,
			"": [null, false, -1.5e-7, 1e21, [], {}],
			text: `${String.fromCharCode(0xd800, 0x2028)}"`,
		};
		// JSON writes -0 as 0. That is accepted on purpose: no comparison of a time tells them apart.
		const accepted: [string, unknown, unknown][] = [
			["plain data", plain, plain],
			["an object without a prototype", Object.assign(Object.create(null), { secret }), { secret }],
			["-0", { secret, dueAt: -0 }, { secret, dueAt: 0 }],
		];
		for (const [name, candidate, stored] of accepted) {
			answer = candidate;
			await expect(
				f.vault.withCredential(
					f.create(owner, given),
					owner,
					{ requestClass: "read" },
					(current) => current,
				),
				name,
			).resolves.toEqual(stored);
		}
	});
	it("refuses a refresh time that JSON would turn into never", async () => {
		const { kinds } = exampleKinds(),
			f = await vaultFixture({ credentialKinds: kinds }),
			owner = example(),
			reference = f.create(owner, exampleValue(later())),
			row = f.row(reference);
		expect(() => f.create(example(), exampleValue(Number.NaN))).toThrow(CredentialError);
		expect(() =>
			f.store.write((tx) =>
				f.vault.replaceInTransaction(tx, reference, owner, exampleValue(Number.NaN)),
			),
		).toThrow(CredentialError);
		expect(count(f)).toBe(1);
		expect(f.row(reference)).toEqual(row);
	});
	it.each(["refuses", "takes"] as const)(
		"still holds the earlier value after a refresh whose answer JSON cuts and a read %s",
		async (strict) => {
			const time = fakeClock(),
				{ registration } = exampleKind(),
				kinds = new CredentialKindRegistry();
			// A scope may be undefined, and JSON drops it then. Only a strict parse misses it on a read.
			kinds.registerCredentialKind("example-kind", {
				...registration,
				parse: (value) => {
					const { scope, ...rest } = value as unknown as ExampleValue & { scope?: string };
					if (strict === "refuses" && !Object.hasOwn(value as object, "scope"))
						throw new Error("DYTEST refused value");
					return { ...(registration.parse(rest) as ExampleValue), scope };
				},
			});
			const f = await vaultFixture({ clock: time.clock, credentialKinds: kinds }),
				owner = example(),
				scoped = (dueAt: number, scope?: string) =>
					({ ...exampleValue(dueAt), scope }) as unknown as CredentialValue,
				current = scoped(time.state.wall, "mail"),
				reference = f.create(owner, current);
			await expect(
				f.vault.withCredential(
					reference,
					owner,
					{
						requestClass: "read",
						refresh: async () => scoped(time.state.wall + 60 * MINUTE),
					},
					() => "unsafe",
				),
			).rejects.toThrow(CredentialError);
			expect(f.actions().map(({ action }) => action)).not.toContain("credential.refreshed");
			expect(keptValue(f, reference, owner)).toEqual(current);
			await expect(
				f.vault.withRevocableCredential(
					reference,
					owner,
					{ signal: new AbortController().signal },
					async (value, state) => ({ value, state }),
				),
			).resolves.toEqual({ value: current, state: "kept" });
		},
	);
	it("refuses a stored value its registration's parse now refuses", async () => {
		const { kinds, state } = exampleKinds(),
			f = await vaultFixture({ credentialKinds: kinds }),
			owner = example(),
			value = exampleValue(),
			reference = f.create(owner, value);
		let uses = 0;
		const read = () =>
			f.vault.withCredential(reference, owner, { requestClass: "read" }, (current) => {
				uses++;
				return current;
			});
		await expect(read()).resolves.toEqual(value);
		state.refuse = true;
		await expect(read()).rejects.toThrow(CredentialError);
		await expect(
			f.vault.withRevocableCredential(
				reference,
				owner,
				{ signal: new AbortController().signal },
				async () => {
					uses++;
				},
			),
		).rejects.toThrow(CredentialError);
		expect(uses).toBe(1);
		state.refuse = false;
		await expect(read()).resolves.toEqual(value);
	});
	it("refuses a registered kind for an account owner or on a vault without its registration", async () => {
		const { kinds } = exampleKinds(),
			f = await vaultFixture({ credentialKinds: kinds }),
			account = { ownerKind: "account", ownerId: newId(), kind: "example-kind" };
		expect(() => f.create(account as unknown as CredentialBinding, exampleValue())).toThrow(
			CredentialError,
		);
		const none = f.open(f.store, undefined, null),
			other = f.open(f.store, undefined, exampleKinds("other-kind").kinds);
		for (const vault of [none, other])
			expect(() =>
				f.store.write((tx) => vault.createInTransaction(tx, example(), exampleValue())),
			).toThrow(CredentialError);
		expect(count(f)).toBe(0);
		f.create(example(), exampleValue());
		expect(count(f)).toBe(1);
	});
	it("refuses use, reads and replacement of an unregistered kind's row but still answers that it exists", async () => {
		const { kinds } = exampleKinds(),
			f = await vaultFixture({ credentialKinds: kinds }),
			owner = example(),
			reference = f.create(owner, exampleValue()),
			row = f.row(reference),
			bare = f.open(f.store, undefined, null);
		const calls: [string, () => unknown][] = [
			["describe", () => bare.describe(reference, owner)],
			[
				"describeInTransaction",
				() => f.store.write((tx) => bare.describeInTransaction(tx, reference, owner)),
			],
			[
				"describeBindingInTransaction",
				() => f.store.write((tx) => bare.describeBindingInTransaction(tx, owner)),
			],
			[
				"replace",
				() =>
					f.store.write((tx) => bare.replaceInTransaction(tx, reference, owner, exampleValue())),
			],
		];
		for (const [name, call] of calls) expect(call, name).toThrow(CredentialError);
		let uses = 0;
		await expect(
			bare.withCredential(reference, owner, { requestClass: "read" }, () => {
				uses++;
			}),
		).rejects.toThrow(CredentialError);
		await expect(
			bare.withRevocableCredential(
				reference,
				owner,
				{ signal: new AbortController().signal },
				async () => {
					uses++;
				},
			),
		).rejects.toThrow(CredentialError);
		expect(uses).toBe(0);
		expect(f.row(reference)).toEqual(row);
		expect(has(f, bare, reference, owner)).toBe(true);
		expect(
			f.store.write((tx) =>
				bare.purgeOwnerInTransaction(tx, { ownerKind: "provider", ownerId: owner.ownerId }),
			),
		).toBe(1);
		expect(f.row(reference)).toBeUndefined();
	});
	it.each([
		["revoke", "revoked"],
		["disconnect", "disconnected"],
		["delete", "deleted"],
	] as const)(
		"lets a %s without the kind's registration end the credential for good",
		async (reason, status) => {
			const f = await vaultFixture({ credentialKinds: exampleKinds().kinds }),
				owner = example(),
				device = { kind: "device", id: newId() } as const,
				reference = f.create(owner, exampleValue()),
				kept = f.create(owner, exampleValue()),
				late = new CredentialKindRegistry(),
				vault = f.open(f.store, undefined, late),
				started = deferred<CredentialUse>(),
				gate = deferred<void>();
			const running = f.vault
				.withCredential(reference, owner, { requestClass: "read" }, async (_, context) => {
					started.resolve(context);
					await gate.promise;
					return "late";
				})
				.catch((error: unknown) => error);
			const { signal } = await started.promise;
			f.store.write((tx) => vault.invalidateInTransaction(tx, reference, owner, reason, device));
			expect(signal.aborted).toBe(true);
			expect(await running).toBeInstanceOf(CredentialError);
			gate.resolve();
			expect(f.row(reference)).toMatchObject({ status, generation: 2, value: null });
			expect(f.actions().at(-1)).toMatchObject({
				action: `credential.${status}`,
				actor_kind: "device",
				actor_id: device.id,
				refs: JSON.stringify({ credential: reference, provider: owner.ownerId }),
			});
			// The registration comes back, but not the credential that ended without it.
			late.registerCredentialKind("example-kind", exampleKind().registration);
			const read = (target: string) =>
				vault.withCredential(target, owner, { requestClass: "read" }, () => "used");
			await expect(read(reference)).rejects.toThrow(CredentialError);
			await expect(read(kept)).resolves.toBe("used");
		},
	);
	it("purges an unregistered kind's row in every status and only under its own binding", async () => {
		const f = await vaultFixture({ credentialKinds: exampleKinds().kinds }),
			owner = example(),
			bare = f.open(f.store, undefined, null),
			references = (["active", "revoke", "disconnect", "delete"] as const).map((change) => {
				const reference = f.create(owner, exampleValue());
				if (change !== "active")
					f.store.write((tx) => f.vault.invalidateInTransaction(tx, reference, owner, change));
				return reference;
			}),
			[first] = references as [string],
			row = f.row(first);
		const wrong: [string, unknown][] = [
			["another owner", example()],
			["another kind", example(owner.ownerId, "other-kind")],
			["an account owner", { ...owner, ownerKind: "account" }],
			["a malformed kind", { ...owner, kind: "Example" }],
		];
		for (const [name, binding] of wrong) {
			expect(
				() =>
					f.store.write((tx) =>
						bare.invalidateInTransaction(tx, first, binding as CredentialBinding, "revoke"),
					),
				name,
			).toThrow(CredentialError);
			expect(
				() =>
					f.store.write((tx) => bare.purgeInTransaction(tx, first, binding as CredentialBinding)),
				name,
			).toThrow(CredentialError);
		}
		expect(f.row(first)).toEqual(row);
		for (const reference of references) {
			f.store.write((tx) => bare.purgeInTransaction(tx, reference, owner));
			expect(f.row(reference)).toBeUndefined();
			expect(f.actions().at(-1)?.action).toBe("credential.purged");
		}
	});
	it("sees a kind registered after the vault was built", async () => {
		const kinds = new CredentialKindRegistry(),
			f = await vaultFixture({ credentialKinds: kinds }),
			owner = example(),
			value = exampleValue();
		expect(() => f.create(owner, value)).toThrow(CredentialError);
		kinds.registerCredentialKind("example-kind", exampleKind().registration);
		const reference = f.create(owner, value);
		await expect(
			f.vault.withCredential(reference, owner, { requestClass: "read" }, (current) => current),
		).resolves.toEqual(value);
	});
	it("takes a holder only when it is a real registry", async () => {
		const { kinds } = exampleKinds(),
			f = await vaultFixture();
		for (const holder of [
			{},
			Object.create(CredentialKindRegistry.prototype),
			new Proxy(kinds, {}),
			null,
		])
			expect(
				() => new CredentialVault(f.store, f.audit, f.key, undefined, holder as never),
			).toThrow(CredentialError);
		const mail = gmail(),
			value = token(later()),
			reference = f.create(mail, value);
		await expect(
			f.vault.withCredential(reference, mail, { requestClass: "read" }, (current) => current),
		).resolves.toEqual(value);
		expect(() => f.create(example(), exampleValue())).toThrow(CredentialError);
		expect(count(f)).toBe(1);
	});
	it("refreshes a registered kind when its refresh time falls in the read window", async () => {
		const time = fakeClock(),
			{ kinds, state } = exampleKinds(),
			f = await vaultFixture({ clock: time.clock, credentialKinds: kinds }),
			owner = example(),
			current = exampleValue(time.state.wall + 20 * MINUTE),
			reference = f.create(owner, current),
			rotated = exampleValue(time.state.wall + 60 * MINUTE);
		let calls = 0;
		const refresh = async (): Promise<CredentialValue> => {
			calls++;
			return rotated;
		};
		const use = (
			target: string,
			binding: CredentialBinding,
			request: Record<string, unknown>,
		): Promise<unknown> =>
			f.vault.withCredential(target, binding, request as never, (value, context) => ({
				value,
				generation: context.generation,
				frozen: Object.isFrozen(value),
			}));
		await expect(
			use(reference, owner, { requestClass: "read", refresh, refreshAheadMs: 15 * MINUTE }),
		).resolves.toEqual({ value: current, generation: 1, frozen: true });
		expect(calls).toBe(0);
		const parsed = state.parsed;
		await expect(
			use(reference, owner, { requestClass: "read", refresh, refreshAheadMs: 25 * MINUTE }),
		).resolves.toEqual({ value: rotated, generation: 2, frozen: true });
		expect(calls).toBe(1);
		// The opened value and the refreshed one, each parsed once more as it is written.
		expect(state.parsed).toBe(parsed + 4);
		expect(f.row(reference)).toMatchObject({ status: "active", generation: 2 });
		expect(unsealWith(f.key, f.row(reference)?.value as Uint8Array, reference, owner, 2)).toEqual(
			rotated,
		);
		const steady = example(),
			steadyValue = exampleValue(null),
			steadyReference = f.create(steady, steadyValue);
		time.advance(365 * 24 * 60 * MINUTE);
		await expect(
			use(steadyReference, steady, {
				requestClass: "read",
				refresh,
				refreshAheadMs: MAX_REFRESH_AHEAD_MS,
			}),
		).resolves.toEqual({ value: steadyValue, generation: 1, frozen: true });
		const sending = example(),
			sendValue = exampleValue(time.state.wall + MINUTE),
			sendReference = f.create(sending, sendValue);
		await expect(use(sendReference, sending, { requestClass: "send", refresh })).resolves.toEqual({
			value: sendValue,
			generation: 1,
			frozen: true,
		});
		time.advance(MINUTE);
		await expect(use(sendReference, sending, { requestClass: "send", refresh })).rejects.toThrow(
			CredentialError,
		);
		expect(calls).toBe(1);
		expect(f.row(sendReference)).toMatchObject({ status: "active", generation: 1 });
		expect(f.row(steadyReference)).toMatchObject({ status: "active", generation: 1 });
	});
	it("refuses a refresh time that is not null or a whole non-negative millisecond count", async () => {
		const unhandled = unhandledRejections();
		let due: unknown = null;
		const kinds = new CredentialKindRegistry();
		kinds.registerCredentialKind("other-kind", {
			ownerKind: "provider",
			profiles: ["chat-completions-v1"],
			parse: (value) => value,
			// A function makes a new answer on each call.
			refreshDueAt: () => (typeof due === "function" ? due() : due) as number | null,
			token: unused,
		});
		const f = await vaultFixture({ credentialKinds: kinds }),
			owner = example(newId(), "other-kind"),
			value = exampleValue(),
			reference = f.create(owner, value);
		let calls = 0;
		const refresh = async (): Promise<CredentialValue> => {
			calls++;
			return exampleValue();
		};
		for (const refused of [
			-1,
			1.5,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			"1",
			2 ** 53,
			() => Promise.reject(new Error(canary())),
		]) {
			due = refused;
			for (const request of [{ requestClass: "read", refresh }, { requestClass: "send" }] as const)
				await expect(
					f.vault.withCredential(reference, owner, request, () => "unsafe"),
					String(refused),
				).rejects.toThrow(CredentialError);
		}
		expect(calls).toBe(0);
		expect(await unhandled()).toEqual([]);
		for (const accepted of [null, later(), 2 ** 53 - 1]) {
			due = accepted;
			await expect(
				f.vault.withCredential(
					reference,
					owner,
					{ requestClass: "read", refresh },
					(current) => current,
				),
			).resolves.toEqual(value);
		}
		expect(calls).toBe(0);
		expect(f.row(reference)).toMatchObject({ status: "active", generation: 1 });
	});
	it("refuses a refreshed registered value that is already due", async () => {
		const time = fakeClock(),
			{ kinds } = exampleKinds(),
			f = await vaultFixture({ clock: time.clock, credentialKinds: kinds });
		for (const after of [0, -1]) {
			const owner = example(),
				current = exampleValue(time.state.wall),
				reference = f.create(owner, current);
			const failure = await f.vault
				.withCredential(
					reference,
					owner,
					{ requestClass: "read", refresh: async () => exampleValue(time.state.wall + after) },
					() => "unsafe",
				)
				.catch((error: unknown) => error);
			expect(failure).toBeInstanceOf(CredentialError);
			expect(f.row(reference)).toMatchObject({ status: "refreshing", generation: 2 });
			expect(keptValue(f, reference, owner)).toEqual(current);
		}
	});
	it("still ends uses of a registered value that is due when its refresh starts", async () => {
		const time = fakeClock(),
			{ kinds } = exampleKinds(),
			f = await vaultFixture({ clock: time.clock, credentialKinds: kinds }),
			owner = example(),
			reference = f.create(owner, exampleValue(time.state.wall + MINUTE)),
			started = deferred<void>(),
			gate = deferred<void>(),
			rotated = exampleValue(time.state.wall + 60 * MINUTE);
		let use: CredentialUse | undefined;
		const reading = f.vault
			.withCredential(reference, owner, { requestClass: "read" }, async (_, context) => {
				use = context;
				started.resolve();
				await gate.promise;
				return "late";
			})
			.catch((error: unknown) => error);
		await started.promise;
		time.advance(MINUTE);
		await expect(
			f.vault.withCredential(
				reference,
				owner,
				{ requestClass: "read", refresh: async () => rotated },
				(value) => value,
			),
		).resolves.toEqual(rotated);
		expect(use?.signal.aborted).toBe(true);
		expect(await reading).toBeInstanceOf(CredentialError);
		gate.resolve();
	});
	it("keeps two holders' kinds apart for vaults on one store", async () => {
		const first = exampleKinds("example-kind", ["responses-api-v1"]),
			second = exampleKinds("other-kind", ["responses-api-v1"]),
			f = await vaultFixture({ credentialKinds: first.kinds }),
			other = f.open(f.store, undefined, second.kinds),
			mine = example(),
			theirs = example(newId(), "other-kind"),
			mineReference = f.create(mine, exampleValue()),
			theirReference = f.store.write((tx) => other.createInTransaction(tx, theirs, exampleValue()));
		expect(() =>
			f.store.write((tx) => other.createInTransaction(tx, example(), exampleValue())),
		).toThrow(CredentialError);
		expect(() => f.create(example(newId(), "other-kind"), exampleValue())).toThrow(CredentialError);
		expect(() => f.vault.describe(theirReference, theirs)).toThrow(CredentialError);
		expect(() => other.describe(mineReference, mine)).toThrow(CredentialError);
		expect(f.vault.describe(mineReference, mine).generation).toBe(1);
		expect(other.describe(theirReference, theirs).generation).toBe(1);
		expect(findProfileCredentialKind(first.kinds, "responses-api-v1")?.kind).toBe("example-kind");
		expect(findProfileCredentialKind(second.kinds, "responses-api-v1")?.kind).toBe("other-kind");
	});
});

describe("credential presence", () => {
	// Each status, set through the vault or, for the two refreshing states, directly.
	const states = (
		f: VaultFixture,
		owner: CredentialBinding,
		value: () => CredentialValue,
	): string[] =>
		(["active", "kept", "empty", "revoke", "disconnect", "delete"] as const).map((state) => {
			const reference = f.create(owner, value());
			if (state === "kept" || state === "empty")
				f.raw((tx) => {
					tx.run(
						`UPDATE main.credentials SET generation=generation+1,status='refreshing'${state === "empty" ? ",value=NULL" : ""} WHERE id=?`,
						[reference],
					);
				});
			else if (state !== "active")
				f.store.write((tx) => f.vault.invalidateInTransaction(tx, reference, owner, state));
			return reference;
		});
	it("answers true for its reference and binding in every status, registered or not", async () => {
		const { kinds } = exampleKinds(),
			f = await vaultFixture({ credentialKinds: kinds }),
			bare = f.open(f.store, undefined, null),
			owners: [CredentialBinding, () => CredentialValue][] = [
				[gmail(), () => token(later())],
				[provider(), keyValue],
				[example(), () => exampleValue()],
			];
		for (const [owner, value] of owners) {
			const references = states(f, owner, value);
			expect(references.map((reference) => f.row(reference)?.status)).toEqual([
				"active",
				"refreshing",
				"refreshing",
				"revoked",
				"disconnected",
				"deleted",
			]);
			expect(f.row(references[1] as string)?.value).toBeInstanceOf(Uint8Array);
			expect(f.row(references[2] as string)?.value).toBeNull();
			for (const reference of references) {
				expect(has(f, f.vault, reference, owner)).toBe(true);
				expect(has(f, bare, reference, owner)).toBe(true);
			}
		}
	});
	it("answers false for a missing reference or any other binding", async () => {
		const { kinds } = exampleKinds(),
			f = await vaultFixture({ credentialKinds: kinds }),
			owner = example(),
			reference = f.create(owner, exampleValue()),
			mail = gmail(),
			mailReference = f.create(mail, token(later()));
		expect(has(f, f.vault, reference, owner)).toBe(true);
		expect(has(f, f.vault, mailReference, mail)).toBe(true);
		const others: [string, CredentialBinding][] = [
			[newId(), owner],
			[reference, example()],
			[reference, example(owner.ownerId, "other-kind")],
			[reference, { ownerKind: "provider", ownerId: owner.ownerId, kind: "provider-key" }],
			[reference, { ownerKind: "account", ownerId: owner.ownerId, kind: "gmail-oauth" }],
			[mailReference, { ownerKind: "account", ownerId: mail.ownerId, kind: "slack-token" }],
			[mailReference, { ownerKind: "provider", ownerId: mail.ownerId, kind: "provider-key" }],
			[mailReference, example(mail.ownerId)],
		];
		for (const [target, binding] of others)
			expect(has(f, f.vault, target, binding), JSON.stringify(binding)).toBe(false);
	});
	it("reads no value and writes nothing", async () => {
		const { kinds, state } = exampleKinds(),
			f = await vaultFixture({ credentialKinds: kinds }),
			owner = example(),
			reference = f.create(owner, exampleValue()),
			altered = Buffer.from(f.row(reference)?.value as Uint8Array);
		altered[40] = (altered[40] ?? 0) ^ 1;
		f.raw((tx) => {
			tx.run("UPDATE main.credentials SET value=? WHERE id=?", [altered, reference]);
		});
		await expect(
			f.vault.withCredential(reference, owner, { requestClass: "read" }, () => "unsafe"),
		).rejects.toThrow(CredentialError);
		const row = f.row(reference),
			audit = f.actions(),
			parsed = state.parsed;
		expect(has(f, f.vault, reference, owner)).toBe(true);
		expect(f.row(reference)).toEqual(row);
		expect(f.actions()).toEqual(audit);
		expect(state.parsed).toBe(parsed);
	});
	it("refuses a malformed reference or binding, a foreign transaction or a locked vault", async () => {
		const { kinds } = exampleKinds(),
			f = await vaultFixture({ credentialKinds: kinds }),
			foreign = await vaultFixture(),
			owner = example(),
			reference = f.create(owner, exampleValue());
		let reads = 0;
		const accessor = Object.defineProperty(
			{ ownerKind: "provider", ownerId: owner.ownerId },
			"kind",
			{
				get() {
					reads++;
					return "example-kind";
				},
				enumerable: true,
			},
		);
		const refused: [string, unknown][] = [
			[reference.toLowerCase(), owner],
			["DYTEST", owner],
			[reference, { ...owner, extra: true }],
			[reference, accessor],
			[reference, new Proxy(owner, {})],
			[reference, { ...owner, kind: "Example" }],
			[reference, { ownerKind: "account", ownerId: owner.ownerId, kind: "example-kind" }],
			[reference, { ownerKind: "provider", ownerId: owner.ownerId, kind: "gmail-oauth" }],
		];
		for (const [target, binding] of refused)
			expect(() => has(f, f.vault, target, binding as CredentialBinding)).toThrow(CredentialError);
		expect(reads).toBe(0);
		expect(() =>
			foreign.store.write((tx) => f.vault.hasCredentialInTransaction(tx, reference, owner)),
		).toThrow(CredentialError);
		let ended: SqlTransaction | undefined;
		f.store.write((tx) => {
			ended = tx;
		});
		expect(() =>
			f.vault.hasCredentialInTransaction(ended as SqlTransaction, reference, owner),
		).toThrow(CredentialError);
		expect(has(f, f.vault, reference, owner)).toBe(true);
		const destroyed = f.open();
		destroyed.destroy();
		expect(() => has(f, destroyed, reference, owner)).toThrow(CredentialError);
		f.key.destroy();
		expect(() => has(f, f.vault, reference, owner)).toThrow(CredentialError);
	});
});
