import type { AiProfile } from "@draftyak/protocol/manifest/ai-http";
import { describe, expect, it } from "vitest";
import {
	BUILTIN_CREDENTIAL_KINDS,
	type CredentialKindRegistration,
	CredentialKindRegistry,
	type CredentialRecovery,
	CredentialRefusal,
	findCredentialKind,
	findProfileCredentialKind,
	isCredentialKindRegistry,
	readCredentialRefusal,
} from "../../src/credentials/registry.ts";
import {
	CredentialRefreshError,
	type CredentialUse,
	type RegisteredCredentialBinding,
	BUILTIN_CREDENTIAL_KINDS as VAULT_KINDS,
} from "../../src/credentials/vault.ts";
import { newId } from "../../src/kernel/ids.ts";

const unused = async (): Promise<never> => {
	throw new Error("DYTEST unused");
};
const example = (profiles: unknown = ["responses-api-v1"]): CredentialKindRegistration => ({
	ownerKind: "provider",
	profiles: profiles as AiProfile[],
	parse: (value: unknown) => value,
	refreshDueAt: () => null,
	token: unused,
});
function thrown(work: () => unknown): unknown {
	try {
		work();
	} catch (error) {
		return error;
	}
	return undefined;
}
const expectRefused = (work: () => unknown): void => {
	const error = thrown(work);
	expect(error).toBeInstanceOf(TypeError);
	expect(error).toHaveProperty("message", "Credential kind registration refused");
};

describe("credential kind registry", () => {
	it("takes a registration and finds it by kind and by each listed profile", () => {
		const kinds = new CredentialKindRegistry(),
			listed: AiProfile[] = ["responses-api-v1", "messages-api-v1"];
		kinds.registerCredentialKind("example-kind", example(listed));
		listed.push("chat-completions-v1");
		const entry = findCredentialKind(kinds, "example-kind");
		expect(entry).toMatchObject({
			kind: "example-kind",
			ownerKind: "provider",
			profiles: ["responses-api-v1", "messages-api-v1"],
		});
		expect(Object.isFrozen(entry)).toBe(true);
		expect(Object.isFrozen(entry?.profiles)).toBe(true);
		expect(entry?.profiles).not.toBe(listed);
		expect(findProfileCredentialKind(kinds, "responses-api-v1")).toBe(entry);
		expect(findProfileCredentialKind(kinds, "messages-api-v1")).toBe(entry);
		expect(findProfileCredentialKind(kinds, "chat-completions-v1")).toBeUndefined();
		for (const kind of BUILTIN_CREDENTIAL_KINDS)
			expect(findCredentialKind(kinds, kind)).toBeUndefined();
		expect(findCredentialKind(kinds, "other-kind")).toBeUndefined();
	});
	it("refuses a built-in, malformed or non-string kind", () => {
		const kinds = new CredentialKindRegistry();
		const refused: unknown[] = [
			...BUILTIN_CREDENTIAL_KINDS,
			"Example",
			"1kind",
			"-kind",
			"kind_x",
			"kind.x",
			" kind",
			"kind\n",
			"kínd",
			"",
			"k".repeat(33),
			1,
			null,
		];
		for (const kind of refused) {
			expectRefused(() => kinds.registerCredentialKind(kind as string, example()));
			expect(findCredentialKind(kinds, kind as string)).toBeUndefined();
		}
		expect(findProfileCredentialKind(kinds, "responses-api-v1")).toBeUndefined();
		kinds.registerCredentialKind("a", example(["responses-api-v1"]));
		kinds.registerCredentialKind("k".repeat(32), example(["messages-api-v1"]));
		expect(findCredentialKind(kinds, "a")?.kind).toBe("a");
		expect(findCredentialKind(kinds, "k".repeat(32))?.kind).toBe("k".repeat(32));
	});
	it("refuses a registration that is not exactly its five plain members", () => {
		const kinds = new CredentialKindRegistry(),
			base = example();
		let reads = 0;
		const accessor = Object.defineProperty(
			{
				ownerKind: "provider",
				profiles: ["responses-api-v1"],
				parse: base.parse,
				refreshDueAt: base.refreshDueAt,
			},
			"token",
			{
				get() {
					reads++;
					return unused;
				},
				enumerable: true,
			},
		);
		class Registration {
			readonly ownerKind = "provider";
			readonly profiles = ["responses-api-v1"];
			readonly parse = base.parse;
			readonly refreshDueAt = base.refreshDueAt;
			readonly token = unused;
		}
		const refused: unknown[] = [
			{ ...base, extra: true },
			{
				ownerKind: "provider",
				profiles: ["responses-api-v1"],
				parse: base.parse,
				refreshDueAt: base.refreshDueAt,
			},
			accessor,
			new Proxy(example(), {}),
			new Registration(),
			null,
			{ ...base, ownerKind: "account" },
			...(["parse", "refreshDueAt", "token"] as const).flatMap((member) => [
				{ ...base, [member]: "DYTEST" },
				{ ...base, [member]: new Proxy(() => null, {}) },
			]),
		];
		for (const registration of refused)
			expectRefused(() =>
				kinds.registerCredentialKind("example-kind", registration as CredentialKindRegistration),
			);
		expect(reads).toBe(0);
		expect(findCredentialKind(kinds, "example-kind")).toBeUndefined();
		expect(findProfileCredentialKind(kinds, "responses-api-v1")).toBeUndefined();
		kinds.registerCredentialKind("example-kind", base);
		expect(findCredentialKind(kinds, "example-kind")?.kind).toBe("example-kind");
	});
	it("refuses an async parse or refreshDueAt and takes an async token", () => {
		const kinds = new CredentialKindRegistry(),
			base = example();
		for (const member of ["parse", "refreshDueAt"] as const)
			expectRefused(() =>
				kinds.registerCredentialKind("example-kind", {
					...base,
					[member]: async () => null,
				} as CredentialKindRegistration),
			);
		expect(findCredentialKind(kinds, "example-kind")).toBeUndefined();
		kinds.registerCredentialKind("example-kind", { ...base, token: unused });
		expect(findCredentialKind(kinds, "example-kind")?.kind).toBe("example-kind");
	});
	it("refuses a profile list that is empty, unknown, repeated or not a plain array", () => {
		const kinds = new CredentialKindRegistry(),
			sparse: string[] = [];
		sparse[1] = "responses-api-v1";
		const refused: unknown[] = [
			[],
			["unknown-api-v1"],
			["responses-api-v1", "responses-api-v1"],
			new Proxy(["responses-api-v1"], {}),
			Object.assign(["responses-api-v1"], { extra: true }),
			sparse,
		];
		for (const profiles of refused)
			expectRefused(() => kinds.registerCredentialKind("example-kind", example(profiles)));
		expect(findCredentialKind(kinds, "example-kind")).toBeUndefined();
		expect(findProfileCredentialKind(kinds, "responses-api-v1")).toBeUndefined();
	});
	it("refuses a kind or a profile already registered on the same holder and keeps the first registration", () => {
		const kinds = new CredentialKindRegistry();
		kinds.registerCredentialKind("example-kind", example(["responses-api-v1"]));
		const entry = findCredentialKind(kinds, "example-kind");
		expectRefused(() => kinds.registerCredentialKind("example-kind", example(["messages-api-v1"])));
		expectRefused(() =>
			kinds.registerCredentialKind("other-kind", example(["messages-api-v1", "responses-api-v1"])),
		);
		expect(findCredentialKind(kinds, "example-kind")).toBe(entry);
		expect(findCredentialKind(kinds, "other-kind")).toBeUndefined();
		expect(findProfileCredentialKind(kinds, "responses-api-v1")).toBe(entry);
		expect(findProfileCredentialKind(kinds, "messages-api-v1")).toBeUndefined();
	});
	it("refuses every registration after close and keeps answering for earlier ones", () => {
		const kinds = new CredentialKindRegistry();
		kinds.registerCredentialKind("example-kind", example(["responses-api-v1"]));
		const entry = findCredentialKind(kinds, "example-kind");
		kinds.close();
		kinds.close();
		expectRefused(() => kinds.registerCredentialKind("other-kind", example(["messages-api-v1"])));
		expect(findCredentialKind(kinds, "example-kind")).toBe(entry);
		expect(findProfileCredentialKind(kinds, "responses-api-v1")).toBe(entry);
		expect(findCredentialKind(kinds, "other-kind")).toBeUndefined();
		expect(findProfileCredentialKind(kinds, "messages-api-v1")).toBeUndefined();
	});
	it("keeps registrations per holder, so two holders take the same profile apart", () => {
		const first = new CredentialKindRegistry(),
			second = new CredentialKindRegistry();
		first.registerCredentialKind("example-kind", example(["responses-api-v1"]));
		second.registerCredentialKind("example-kind", example(["responses-api-v1"]));
		const mine = findCredentialKind(first, "example-kind"),
			theirs = findCredentialKind(second, "example-kind");
		expect(mine).toBeDefined();
		expect(theirs).toBeDefined();
		expect(mine).not.toBe(theirs);
		expect(findProfileCredentialKind(first, "responses-api-v1")).toBe(mine);
		expect(findProfileCredentialKind(second, "responses-api-v1")).toBe(theirs);
		first.registerCredentialKind("other-kind", example(["messages-api-v1"]));
		const third = new CredentialKindRegistry();
		third.registerCredentialKind("example-kind", example(["messages-api-v1"]));
		expect(findProfileCredentialKind(first, "messages-api-v1")?.kind).toBe("other-kind");
		expect(findProfileCredentialKind(third, "messages-api-v1")?.kind).toBe("example-kind");
		expect(findCredentialKind(third, "other-kind")).toBeUndefined();
		expect(findProfileCredentialKind(second, "messages-api-v1")).toBeUndefined();
	});
	it("calls a registration's functions as captured, with the registration as receiver", async () => {
		const kinds = new CredentialKindRegistry(),
			receivers: unknown[] = [];
		const registration = {
			ownerKind: "provider" as const,
			profiles: ["responses-api-v1" as const],
			parse(value: unknown): unknown {
				receivers.push(this);
				return { parsed: value };
			},
			refreshDueAt(_value: unknown): number | null {
				receivers.push(this);
				return 5;
			},
			token<T>(
				reference: string,
				binding: RegisteredCredentialBinding,
				signal: AbortSignal,
				use: (bearer: string, context: CredentialUse) => Promise<T>,
			): Promise<T> {
				receivers.push(this);
				return use("DYTEST-bearer", { reference, binding, generation: 1, signal });
			},
		};
		kinds.registerCredentialKind("example-kind", registration);
		registration.parse = () => ({ parsed: "DYTEST swapped" });
		registration.refreshDueAt = () => 7;
		registration.token = unused;
		const entry = findCredentialKind(kinds, "example-kind");
		expect(entry?.parse("DYTEST")).toEqual({ parsed: "DYTEST" });
		expect(entry?.refreshDueAt({})).toBe(5);
		const binding: RegisteredCredentialBinding = {
			ownerKind: "provider",
			ownerId: newId(),
			kind: "example-kind",
		};
		await expect(
			entry?.token(newId(), binding, new AbortController().signal, async (bearer, context) => [
				bearer,
				context.binding,
			]),
		).resolves.toEqual(["DYTEST-bearer", binding]);
		expect(receivers).toHaveLength(3);
		for (const receiver of receivers) expect(receiver).toBe(registration);
	});
	it("reads registrations only through a real holder", () => {
		const kinds = new CredentialKindRegistry();
		kinds.registerCredentialKind("example-kind", example(["responses-api-v1"]));
		const lookalikes: unknown[] = [
			{},
			Object.create(CredentialKindRegistry.prototype),
			new Proxy(kinds, {}),
		];
		for (const lookalike of lookalikes) {
			expect(isCredentialKindRegistry(lookalike)).toBe(false);
			for (const find of [
				() => findCredentialKind(lookalike as CredentialKindRegistry, "example-kind"),
				() => findProfileCredentialKind(lookalike as CredentialKindRegistry, "responses-api-v1"),
			]) {
				const error = thrown(find);
				expect(error).toBeInstanceOf(TypeError);
				expect(error).toHaveProperty("message", "Credential kind registry required");
			}
		}
		class Holder extends CredentialKindRegistry {}
		const holder = new Holder();
		holder.registerCredentialKind("example-kind", example(["responses-api-v1"]));
		expect(isCredentialKindRegistry(kinds)).toBe(true);
		expect(isCredentialKindRegistry(holder)).toBe(true);
		expect(findProfileCredentialKind(holder, "responses-api-v1")?.kind).toBe("example-kind");
	});
	it("lists the four built-in kinds in one frozen list that the vault exports too", () => {
		expect(BUILTIN_CREDENTIAL_KINDS).toEqual([
			"gmail-oauth",
			"slack-token",
			"slack-app-token",
			"provider-key",
		]);
		expect(Object.isFrozen(BUILTIN_CREDENTIAL_KINDS)).toBe(true);
		expect(VAULT_KINDS).toBe(BUILTIN_CREDENTIAL_KINDS);
	});
});

describe("credential refusal", () => {
	it("carries a code and a recovery with the status each recovery maps to", () => {
		for (const [recovery, status] of [
			["reauth", 401],
			["never", 403],
			["backoff", 503],
		] as const) {
			const refusal = new CredentialRefusal("EXAMPLE_REFUSED", recovery);
			expect(refusal).toBeInstanceOf(Error);
			expect(refusal.message).toBe("Credential refused");
			expect(refusal.code).toBe("EXAMPLE_REFUSED");
			expect(refusal.recovery).toBe(recovery);
			expect(refusal.status).toBe(status);
		}
	});
	it("refuses a malformed code or an unknown recovery with TypeError", () => {
		const refused: [unknown, unknown][] = [
			["", "reauth"],
			["a", "reauth"],
			["1A", "reauth"],
			["A-B", "never"],
			["A B", "never"],
			[`A${"B".repeat(64)}`, "backoff"],
			[401, "reauth"],
			[["EXAMPLE_REFUSED"], "never"],
			["EXAMPLE_REFUSED", "retry"],
		];
		for (const [code, recovery] of refused) {
			const error = thrown(
				() => new CredentialRefusal(code as string, recovery as CredentialRecovery),
			);
			expect(error).toBeInstanceOf(TypeError);
			expect(error).toHaveProperty("message", "Unknown credential refusal");
		}
		expect(new CredentialRefusal(`A${"B".repeat(63)}`, "backoff").code).toHaveLength(64);
	});
	it("checks its code and recovery before the error exists, and its class is frozen", () => {
		expect(Object.isFrozen(CredentialRefusal)).toBe(true);
		expect(Object.isFrozen(CredentialRefusal.prototype)).toBe(true);
		expect(Reflect.setPrototypeOf(CredentialRefusal, function swapped() {})).toBe(false);
		expect(Object.getPrototypeOf(CredentialRefusal)).toBe(Error);
		// Building the base error reads the new target's prototype once.
		let reads = 0;
		const target = new Proxy(function target() {}, {
			get(object, key, receiver) {
				if (key === "prototype") reads++;
				return Reflect.get(object, key, receiver);
			},
		});
		for (const [code, recovery] of [
			["A-B", "reauth"],
			["EXAMPLE_REFUSED", "retry"],
		])
			expect(
				thrown(() => Reflect.construct(CredentialRefusal, [code, recovery], target)),
			).toBeInstanceOf(TypeError);
		expect(reads).toBe(0);
		const refusal: unknown = Reflect.construct(
			CredentialRefusal,
			["EXAMPLE_REFUSED", "backoff"],
			target,
		);
		expect(reads).toBe(1);
		expect(readCredentialRefusal(refusal)).toEqual({
			code: "EXAMPLE_REFUSED",
			recovery: "backoff",
			status: 503,
		});
	});
	it("is recognized only by its private brand", () => {
		const facts = readCredentialRefusal(new CredentialRefusal("EXAMPLE_REFUSED", "never"));
		expect(facts).toEqual({ code: "EXAMPLE_REFUSED", recovery: "never", status: 403 });
		expect(Object.isFrozen(facts)).toBe(true);
		class Louder extends CredentialRefusal {
			override get status(): 401 | 403 | 503 {
				return 503;
			}
		}
		const louder = new Louder("EXAMPLE_REFUSED", "reauth");
		expect(louder.status).toBe(503);
		expect(readCredentialRefusal(louder)).toEqual({
			code: "EXAMPLE_REFUSED",
			recovery: "reauth",
			status: 401,
		});
		let reads = 0;
		const lookalike = {
			get code() {
				reads++;
				return "EXAMPLE_REFUSED";
			},
			get recovery() {
				reads++;
				return "never";
			},
			get status() {
				reads++;
				return 403;
			},
		};
		for (const candidate of [
			lookalike,
			Object.create(CredentialRefusal.prototype),
			new Proxy(new CredentialRefusal("EXAMPLE_REFUSED", "never"), {}),
			new CredentialRefreshError("temporary"),
			null,
			"EXAMPLE_REFUSED",
		])
			expect(readCredentialRefusal(candidate)).toBeUndefined();
		expect(reads).toBe(0);
	});
});
