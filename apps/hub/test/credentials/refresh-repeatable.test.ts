import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	CREDENTIAL_REFRESH_TIMEOUT_MS,
	type CredentialBinding,
	CredentialError,
	type CredentialRefresh,
	CredentialRefreshError,
	type CredentialUse,
	type CredentialValue,
} from "../../src/credentials/vault.ts";
import type { TimerClock } from "../../src/kernel/clock.ts";
import {
	canary,
	cleanupFixtures,
	deferred,
	example,
	exampleKinds,
	exampleValue,
	type FakeClock,
	fakeClock,
	gmail,
	keyValue,
	slack,
	slackValue,
	token,
	type VaultFixture,
	vaultFixture,
} from "./helpers.ts";

afterEach(cleanupFixtures);
const SECOND = 1_000,
	MINUTE = 60 * SECOND,
	HOUR = 60 * MINUTE,
	DAY = 24 * HOUR,
	/** How early a read renews here. */
	AHEAD = 5 * MINUTE;
const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

interface Stored extends FakeClock {
	readonly f: VaultFixture;
	readonly owner: CredentialBinding;
	readonly reference: string;
	readonly value: CredentialValue;
	/** A value of the same kind that ends so long from now. */
	readonly until: (ms: number) => CredentialValue;
	/** A read that renews the value early; an error comes back as the answer. */
	readonly read: (refresh: CredentialRefresh, vault?: VaultFixture["vault"]) => Promise<unknown>;
	readonly generation: () => number | undefined;
	/** What a send learns about the value. */
	readonly state: FakeClock["state"];
	readonly sendState: () => string;
}
const kinds = {
	mailbox: [gmail, token],
	chat: [slack, slackValue],
	registered: [example, exampleValue],
} as const;
/** A stored value that ends so long from now, on a clock that moves only by hand. */
async function stored(
	lifeMs: number,
	kind: keyof typeof kinds = "mailbox",
	clock?: (time: FakeClock) => TimerClock,
): Promise<Stored> {
	const time = fakeClock(),
		[binding, make] = kinds[kind],
		f = await vaultFixture({
			clock: clock?.(time) ?? time.clock,
			credentialKinds: exampleKinds().kinds,
		}),
		owner = binding(),
		until = (ms: number) => make(time.state.wall + ms),
		value = until(lifeMs),
		reference = f.create(owner, value);
	return {
		...time,
		f,
		owner,
		reference,
		value,
		until,
		read: (refresh, vault = f.vault) =>
			vault
				.withCredential(
					reference,
					owner,
					{ requestClass: "read", refresh, refreshAheadMs: AHEAD },
					(current) => current,
				)
				.catch((error: unknown) => error),
		generation: () => f.row(reference)?.generation,
		sendState: () => f.store.write((tx) => f.vault.refreshStateInTransaction(tx, owner, AHEAD)),
	};
}
/** An exchange that waits until the test settles it. */
function exchange() {
	const started = deferred<CredentialUse>(),
		answer = deferred<CredentialValue>(),
		state = { calls: 0 };
	const refresh: CredentialRefresh = (_, context) => {
		state.calls++;
		started.resolve(context);
		return answer.promise;
	};
	return { started: started.promise, answer, refresh, state };
}
/** Makes saving a value in use fail until the returned function is called. */
async function brokenSave(f: VaultFixture): Promise<() => void> {
	writeFileSync(
		path.join(f.fault, "0001_save.sql"),
		`CREATE TABLE save_fault(broken INTEGER NOT NULL) STRICT;
		INSERT INTO save_fault(broken) VALUES(1);
		CREATE TRIGGER save_failure AFTER UPDATE ON credentials
		WHEN NEW.status<>'refreshing' AND (SELECT broken FROM save_fault)=1
		BEGIN SELECT RAISE(ABORT,'DYTEST save'); END;`,
	);
	await f.store.migrate("fault");
	return () => f.raw((tx) => tx.run("UPDATE save_fault SET broken=0"));
}

type End = (s: Stored, pending: ReturnType<typeof exchange>) => void;
const ends: readonly [string, End][] = [
	["failed for now", (_, { answer }) => answer.reject(new CredentialRefreshError("temporary"))],
	["failed without a clear end", (_, { answer }) => answer.reject(new Error(canary()))],
	["never answered", (s) => s.advance(CREDENTIAL_REFRESH_TIMEOUT_MS)],
	["answered with something else", (_, { answer }) => answer.resolve(keyValue())],
	["answered with a value that is over", (s, { answer }) => answer.resolve(s.until(0))],
	["was answered but not saved", (s, { answer }) => answer.resolve(s.until(HOUR))],
];

describe("a kind whose exchange may be repeated", () => {
	it.each(ends)("keeps its value in use after an exchange that %s", async (name, end) => {
		const s = await stored(4 * MINUTE),
			{ f, reference, owner, value } = s,
			other = f.open(),
			repair = name.endsWith("not saved") ? await brokenSave(f) : undefined,
			begun = deferred<void>(),
			sent = deferred<void>(),
			sending = f.vault.withCredential(reference, owner, { requestClass: "send" }, async () => {
				begun.resolve();
				await sent.promise;
				return "sent";
			});
		await begun.promise;
		const before = [f.row(reference), f.actions()],
			pending = exchange(),
			reads = [s.read(pending.refresh), s.read(pending.refresh, other)];
		expect((await pending.started).generation).toBe(1);
		expect(s.sendState()).toBe("running");
		expect(other.describe(reference, owner).generation).toBe(1);
		end(s, pending);
		expect(await Promise.all(reads)).toEqual([value, value]);
		expect(pending.state.calls).toBe(1);
		sent.resolve();
		await expect(sending).resolves.toBe("sent");
		expect([f.row(reference), f.actions()]).toEqual(before);
		expect(s.sendState()).toBe("due");

		repair?.();
		const renewed = s.until(HOUR),
			reopened = f.open(f.reopen());
		expect(reopened.describe(reference, owner).generation).toBe(1);
		expect(await s.read(async () => renewed, reopened)).toEqual(renewed);
		expect(f.row(reference)).toMatchObject({ status: "active", generation: 2 });
		expect(f.actions().at(-1)).toMatchObject({ action: "credential.refreshed", actor_id: null });
	});

	it("is asked for again after a pause that doubles up to five minutes, however often it fails", async () => {
		const s = await stored(0);
		let calls = 0;
		const failing: CredentialRefresh = async () => {
			calls++;
			throw new Error(canary());
		};
		expect(await s.read(failing)).toBeInstanceOf(CredentialError);
		for (const seconds of [5, 10, 20, 40, 80, 160, 300, 300, 300]) {
			const asked = calls;
			s.advance(seconds * SECOND - 1);
			expect(await s.read(failing)).toBeInstanceOf(CredentialError);
			expect(calls).toBe(asked);
			s.advance(1);
			expect(await s.read(failing)).toBeInstanceOf(CredentialError);
			expect(calls).toBe(asked + 1);
		}
		s.advance(5 * MINUTE);
		const renewed = s.until(HOUR);
		expect(await s.read(async () => renewed)).toEqual(renewed);
		s.advance(56 * MINUTE);
		calls = 0;
		for (const [wait, asked] of [
			[0, 1],
			[5 * SECOND - 1, 1],
			[1, 2],
		] as const) {
			s.advance(wait);
			expect(await s.read(failing)).toEqual(renewed);
			expect(calls).toBe(asked);
		}
	});

	it.each([
		[90 * SECOND, 90 * SECOND],
		[1, 5 * SECOND],
		[10 * HOUR, HOUR],
	])(
		"waits %i ms when the provider asks for it, but not without an end (%i ms)",
		async (asked, wait) => {
			const s = await stored(0),
				renewed = s.until(3 * HOUR);
			let calls = 0;
			await s.read(() => Promise.reject(new CredentialRefreshError("temporary", asked)));
			const next = async () => {
				calls++;
				return renewed;
			};
			s.advance(wait - 1);
			expect(await s.read(next)).toBeInstanceOf(CredentialError);
			expect(calls).toBe(0);
			s.advance(1);
			expect(await s.read(next)).toEqual(renewed);
		},
	);

	it("refuses a wait that is no time", () => {
		for (const wait of [-1, Number.NaN])
			expect(() => new CredentialRefreshError("temporary", wait)).toThrow(TypeError);
	});

	it("measures the pause by the clock that nobody sets", async () => {
		const s = await stored(-DAY),
			next = exchange();
		await s.read(() => Promise.reject(new Error(canary())));
		s.state.wall += HOUR;
		expect(await s.read(next.refresh)).toBeInstanceOf(CredentialError);
		s.state.wall -= 2 * HOUR;
		expect(await s.read(next.refresh)).toBeInstanceOf(CredentialError);
		expect(next.state.calls).toBe(0);
		s.advance(5 * SECOND);
		next.answer.resolve(s.until(HOUR));
		expect(await s.read(next.refresh)).toEqual(await next.answer.promise);
	});

	it.each([
		["that works", 0, "new"],
		["that fails while the value lasts", 4 * MINUTE, "old"],
		["that fails once the value is over", 0, "none"],
	] as const)("has twenty callers share one exchange %s", async (_, life, outcome) => {
		const s = await stored(life),
			facades = [s.f.vault, s.f.open()],
			pending = exchange(),
			renewed = s.until(HOUR),
			reads = Array.from({ length: 20 }, (_item, index) =>
				s.read(pending.refresh, facades[index % 2]),
			);
		await pending.started;
		if (outcome === "new") pending.answer.resolve(renewed);
		else pending.answer.reject(new Error(canary()));
		const answers = await Promise.all(reads);
		if (outcome === "none")
			for (const answer of answers) expect(answer).toBeInstanceOf(CredentialError);
		else
			for (const answer of answers) expect(answer).toEqual(outcome === "new" ? renewed : s.value);
		expect(pending.state.calls).toBe(1);
		expect(s.generation()).toBe(outcome === "new" ? 2 : 1);
	});

	it("is exchanged again at once after a stop in the middle of an exchange", async () => {
		const s = await stored(0),
			{ f, reference } = s,
			row = f.row(reference),
			pending = exchange(),
			read = s.read(pending.refresh);
		const context = await pending.started;
		f.vault.destroy();
		expect(context.signal.aborted).toBe(true);
		expect(await read).toBeInstanceOf(CredentialError);
		expect(f.row(reference)).toEqual(row);
		// Another part of the hub goes on, and the stop of the first says nothing about the provider.
		const beside = exchange(),
			second = s.read(beside.refresh, f.open());
		await beside.started;
		const vault = f.open(f.reopen());
		expect(f.row(reference)).toEqual(row);
		const renewed = s.until(HOUR);
		expect(await s.read(async () => renewed, vault)).toEqual(renewed);
		pending.answer.resolve(s.until(HOUR));
		beside.answer.resolve(s.until(HOUR));
		expect(await second).toBeInstanceOf(CredentialError);
		expect(f.row(reference)).toMatchObject({ status: "active", generation: 2 });
		expect(await s.read(async () => s.until(HOUR), vault)).toEqual(renewed);
	});

	it("takes no answer that comes after the time limit", async () => {
		const s = await stored(0),
			pending = exchange(),
			read = s.read(pending.refresh);
		await pending.started;
		s.advance(CREDENTIAL_REFRESH_TIMEOUT_MS);
		expect(await read).toBeInstanceOf(CredentialError);
		pending.answer.resolve(s.until(HOUR));
		await turn();
		expect(s.generation()).toBe(1);
		expect(s.waits.size).toBe(0);
	});

	it.each(
		(["revoke", "disconnect", "delete", "purge", "replace"] as const).flatMap((change) =>
			(["answer", "temporary", "invalid_grant", "error"] as const).map(
				(outcome) => [change, outcome] as const,
			),
		),
	)("never undoes a %s during its exchange (%s)", async (change, outcome) => {
		const s = await stored(4 * MINUTE),
			{ f, reference, owner } = s,
			pending = exchange(),
			read = s.read(pending.refresh),
			replacement = s.until(MINUTE);
		await pending.started;
		f.store.write((tx) => {
			if (change === "replace") f.vault.replaceInTransaction(tx, reference, owner, replacement);
			else if (change === "purge") f.vault.purgeInTransaction(tx, reference, owner);
			else f.vault.invalidateInTransaction(tx, reference, owner, change);
		});
		const after = [f.row(reference), f.actions()];
		if (outcome === "answer") pending.answer.resolve(s.until(HOUR));
		else
			pending.answer.reject(
				outcome === "error" ? new Error(canary()) : new CredentialRefreshError(outcome),
			);
		expect(await read).toBeInstanceOf(CredentialError);
		await turn();
		expect([f.row(reference), f.actions()]).toEqual(after);
		// Nor does the old exchange make the new value wait for its own.
		const renewed = s.until(HOUR),
			next = await s.read(async () => renewed);
		if (change === "replace") expect(next).toEqual(renewed);
		else expect(next).toBeInstanceOf(CredentialError);
	});

	it("ends for good with invalid_grant, for everyone who uses it or waits for it", async () => {
		const s = await stored(4 * MINUTE),
			{ f, reference, owner } = s,
			begun = deferred<CredentialUse>(),
			using = f.vault
				.withCredential(reference, owner, { requestClass: "send" }, (_, context) => {
					begun.resolve(context);
					return new Promise(() => undefined);
				})
				.catch((error: unknown) => error),
			use = await begun.promise,
			pending = exchange(),
			reads = [s.read(pending.refresh), s.read(pending.refresh, f.open())];
		await pending.started;
		pending.answer.reject(new CredentialRefreshError("invalid_grant"));
		for (const answer of await Promise.all([using, ...reads]))
			expect(answer).toBeInstanceOf(CredentialError);
		expect(use.signal.aborted).toBe(true);
		const ended = { status: "revoked", value: null, generation: 2 };
		expect(f.row(reference)).toMatchObject(ended);
		expect(f.actions().map(({ action }) => action)).toEqual([
			"credential.created",
			"credential.revoked",
		]);
		s.advance(HOUR);
		expect(await s.read(pending.refresh)).toBeInstanceOf(CredentialError);
		expect(pending.state.calls).toBe(1);
		const vault = f.open(f.reopen());
		expect(f.row(reference)).toMatchObject(ended);
		const replacement = s.until(HOUR);
		f.store.write((tx) => vault.replaceInTransaction(tx, reference, owner, replacement));
		expect(await s.read(pending.refresh, vault)).toEqual(replacement);
	});

	it("is refused again later when its end couldn't be saved", async () => {
		const s = await stored(4 * MINUTE),
			{ f, reference } = s,
			row = f.row(reference),
			repair = await brokenSave(f);
		let calls = 0;
		const refused: CredentialRefresh = async () => {
			calls++;
			throw new CredentialRefreshError("invalid_grant");
		};
		expect(await s.read(refused)).toBeInstanceOf(CredentialError);
		expect(f.row(reference)).toEqual(row);
		repair();
		expect(await s.read(refused)).toEqual(s.value);
		expect(calls).toBe(1);
		s.advance(5 * SECOND);
		expect(await s.read(refused)).toBeInstanceOf(CredentialError);
		expect(f.row(reference)).toMatchObject({ status: "revoked", value: null });
	});

	it.each([-3 * DAY, -3 * HOUR, -50 * MINUTE, -30 * SECOND, 0, 50 * MINUTE, 3 * HOUR, 3 * DAY])(
		"is renewed within its life, and once, when the clock is set by %i ms",
		async (jump) => {
			const s = await stored(HOUR);
			let calls = 0;
			const refresh: CredentialRefresh = async () => {
				calls++;
				return s.until(HOUR);
			};
			s.state.wall += jump;
			let minutes = 0;
			for (; calls === 0 && minutes < 61; minutes++) {
				s.advance(minutes === 0 ? 0 : MINUTE);
				expect(await s.read(refresh)).toMatchObject({ kind: "gmail-oauth" });
			}
			expect(calls).toBe(1);
			for (let more = 0; more < 54; more++) {
				s.advance(MINUTE);
				await s.read(refresh);
			}
			expect(calls).toBe(1);
		},
	);

	it("is still used as it is while a clock that was set keeps its renewal from working", async () => {
		const s = await stored(HOUR),
			{ f, reference, owner } = s,
			pending = exchange();
		s.state.wall -= 3 * DAY;
		pending.answer.reject(new Error(canary()));
		expect(await s.read(pending.refresh)).toEqual(s.value);
		for (const requestClass of ["read", "send"] as const)
			await expect(
				f.vault.withCredential(reference, owner, { requestClass }, (value) => value),
			).resolves.toEqual(s.value);
		expect(pending.state.calls).toBe(1);
	});

	it("isn't blocked for good by a clock that stops telling the time", async () => {
		const clock = { broken: false },
			s = await stored(0, "mailbox", (time) => ({
				...time.clock,
				monotonicMs: () => (clock.broken ? Number.NaN : time.clock.monotonicMs()),
			}));
		let calls = 0;
		const renewed = s.until(HOUR),
			refresh: CredentialRefresh = async () => {
				calls++;
				return renewed;
			};
		clock.broken = true;
		expect(await s.read(refresh)).toBeInstanceOf(CredentialError);
		expect(calls).toBe(0);
		clock.broken = false;
		expect(await s.read(refresh)).toEqual(renewed);
	});

	it("ends the uses of a value that is over when its exchange starts", async () => {
		const s = await stored(MINUTE),
			{ f, reference, owner } = s,
			begun = deferred<CredentialUse>(),
			using = f.vault
				.withCredential(reference, owner, { requestClass: "read" }, (_, context) => {
					begun.resolve(context);
					return new Promise(() => undefined);
				})
				.catch((error: unknown) => error),
			use = await begun.promise,
			pending = exchange();
		s.advance(MINUTE);
		const read = s.read(pending.refresh);
		await pending.started;
		expect(use.signal.aborted).toBe(true);
		expect(await using).toBeInstanceOf(CredentialError);
		pending.answer.resolve(s.until(HOUR));
		expect(await read).toMatchObject({ kind: "gmail-oauth" });
	});
});

describe("a kind whose exchange may use up its refresh token", () => {
	it.each(
		(["chat", "registered"] as const).flatMap((kind) =>
			ends.map(([name, end]) => [kind, name, end] as const),
		),
	)("stays as it was (%s) after an exchange that %s", async (kind, name, end) => {
		const s = await stored(4 * MINUTE, kind),
			{ f, reference, owner, value } = s,
			pending = exchange();
		if (name.endsWith("not saved")) await brokenSave(f);
		const read = s.read(pending.refresh);
		expect((await pending.started).generation).toBe(2);
		expect(f.row(reference)?.status).toBe("refreshing");
		expect(() => f.vault.describe(reference, owner)).toThrow(CredentialError);
		end(s, pending);
		expect(await read).toBeInstanceOf(CredentialError);
		const again = async () => s.until(HOUR);
		if (name === "failed for now") {
			expect(f.row(reference)).toMatchObject({ status: "active", generation: 3 });
			await expect(
				f.vault.withCredential(reference, owner, { requestClass: "send" }, (current) => current),
			).resolves.toEqual(value);
			// Without a pause, too.
			expect(await s.read(again)).not.toBeInstanceOf(CredentialError);
			return;
		}
		s.advance(DAY);
		for (const vault of [f.vault, f.open(f.reopen())]) {
			expect(f.row(reference)).toMatchObject({ status: "refreshing", generation: 2 });
			expect(await s.read(again, vault)).toBeInstanceOf(CredentialError);
		}
	});

	it("isn't renewed early because it seems to last for years", async () => {
		const s = await stored(400 * DAY, "chat"),
			pending = exchange();
		expect(await s.read(pending.refresh)).toEqual(s.value);
		expect(pending.state.calls).toBe(0);
	});
});
