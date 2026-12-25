import { randomUUID } from "node:crypto";
import { OutboxPage } from "@draftyak/protocol/inbox-api";
import { afterAll, beforeAll, expect, it } from "vitest";
import { nativeOutboxContext } from "../../src/lifecycle/session.ts";
import type { NativeProposalRecord } from "../../src/outbox/propose.ts";
import type { Answer, DraftApi } from "./draft-api-fixture.ts";

const [{ newId }, { emailContent }, { closeNativeApis, seedAccounts }, { openDraftApi }] =
	await Promise.all([
		import("../../src/kernel/ids.ts"),
		import("../drafts/mailbox-fixture.ts"),
		import("./native-api-fixture.ts"),
		import("./draft-api-fixture.ts"),
	]);

let api: DraftApi;
beforeAll(async () => {
	// Proposals can be read before the hub has mail tables.
	api = await openDraftApi(false);
}, 120_000);
afterAll(async () => {
	api?.close();
	await closeNativeApis();
}, 60_000);

const PATH = "/api/v1/outbox";
const FLAG = { code: "NEW_RECIPIENT", severity: "ack", detail: "sender@example.invalid" } as const;
const error = (status: number, code: string): object => ({ status, value: { code } });
const INVALID = error(400, "INVALID_REQUEST");
const FORBIDDEN = error(403, "FORBIDDEN");
const NOT_FOUND = error(404, "NOT_FOUND");
const UNAVAILABLE = error(503, "UNAVAILABLE");
const propose = (text = `DYTEST ${randomUUID()}`): NativeProposalRecord =>
	api.propose(api.box.create(emailContent({ body: text }), { flags: [FLAG] }));
const item = (record: NativeProposalRecord): object => ({
	id: record.id,
	accountId: record.accountId,
	draftId: record.draftId,
	rev: record.rev,
	proposedBy: { kind: "owner", id: api.user },
	contentHash: record.contentHash,
	flagsHash: record.flagsHash,
	notBefore: record.notBefore,
	deliverBy: record.deliverBy,
	requiredApprovals: 1,
	createdAt: record.createdAt,
	updatedAt: record.updatedAt,
	state: record.state,
	stateReason: null,
});
const page = (query = ""): Answer => {
	const before = api.tables();
	const answer = api.get(`${PATH}?accountId=${api.box.account.id}${query}`);
	expect(api.tables()).toEqual(before);
	return answer;
};
const setRow = (id: string, column: "mac" | "user_id" | "account_id", value: string): string =>
	api.f.session.store.write((tx) => {
		const row = tx.get<{ value: string }>(`SELECT ${column} AS value FROM main.outbox WHERE id=?`, [
			id,
		]);
		tx.run(`UPDATE main.outbox SET ${column}=? WHERE id=?`, [value, id]);
		return row?.value ?? "";
	});

it("answers an account without proposals, and no other account", () => {
	expect(page()).toMatchObject({
		status: 200,
		value: { accountId: api.box.account.id, items: [], nextBefore: null },
	});
	const [foreign] = seedAccounts(api.f, 1, newId()) as [string];
	for (const id of [foreign, newId()])
		expect(api.get(`${PATH}?accountId=${id}`)).toMatchObject(NOT_FOUND);
});

it("shows a proposal in the state it has now, without its text", async () => {
	const pending = propose();
	const read = () => api.get(`${PATH}/${pending.id}`);
	expect(read()).toMatchObject({ status: 200, value: item(pending) });
	expect(read().text).not.toContain("DYTEST");
	const approved = await api.approve(pending.id);
	expect(approved.state).toBe("APPROVED");
	expect(read()).toMatchObject({ status: 200, value: item(approved) });
	const { draftId, id } = propose();
	expect(api.save(draftId, 1, emailContent({ body: "DYTEST edited" })).status).toBe(200);
	expect(api.get(`${PATH}/${id}`)).toMatchObject({ status: 200, value: { state: "SUPERSEDED" } });
	expect(
		OutboxPage.parse(page().value)
			.items.map(({ state }) => state)
			.sort(),
	).toEqual(["APPROVED", "SUPERSEDED"]);
	expect(api.get(`${PATH}/${newId()}`)).toMatchObject(NOT_FOUND);
});

it("refuses a changed row and gives no part of its page", () => {
	const { id } = propose();
	const kept = page();
	const [other] = seedAccounts(api.f, 1) as [string];
	const stranger = newId();
	api.f.session.store.write((tx) =>
		tx.run("INSERT INTO main.users(id,created_at) VALUES(?,1)", [stranger]),
	);
	for (const [column, value] of [
		["mac", "0".repeat(64)],
		["user_id", stranger],
	] as const) {
		const before = setRow(id, column, value);
		expect([column, api.get(`${PATH}/${id}`)]).toMatchObject([column, UNAVAILABLE]);
		expect([column, page()]).toMatchObject([column, UNAVAILABLE]);
		setRow(id, column, before);
	}
	const account = setRow(id, "account_id", other);
	expect(api.get(`${PATH}/${id}`)).toMatchObject(UNAVAILABLE);
	expect(api.get(`${PATH}?accountId=${other}`)).toMatchObject(UNAVAILABLE);
	setRow(id, "account_id", account);
	expect(page()).toEqual(kept);
});

it("knows no proposal of an account that was removed", () => {
	const { account, accounts, database } = api.box;
	const [accountId] = seedAccounts(api.f, 1) as [string];
	const { id } = api.propose(api.box.create(emailContent(), { accountId }));
	const paths = [`${PATH}/${id}`, `${PATH}?accountId=${accountId}`];
	for (const path of paths) expect(api.get(path)).toMatchObject({ status: 200 });
	database.write((scope) => {
		const record = accounts.get(scope, account.userId, accountId);
		if (!record) throw new Error("DYTEST account missing");
		const leaving = accounts.replace(
			scope,
			{ ...record.account, status: "disconnecting" },
			record.generation,
		);
		accounts.retire(scope, account.userId, accountId, leaving.generation);
	});
	const before = api.tables();
	for (const path of paths) expect(api.get(path)).toMatchObject(NOT_FOUND);
	expect(api.tables()).toEqual(before);
	expect(api.stored(id).state).toBe("PENDING_APPROVAL");
});

it("takes exactly the described paths, parameters and methods", () => {
	const { id, accountId } = propose();
	for (const target of [
		"",
		"?",
		`?accountId=${accountId.toLowerCase()}`,
		`?accountId=${accountId}&`,
		`?accountId=${accountId}&before=`,
		`?accountId=${accountId}&before=${id.toLowerCase()}`,
		`?accountId=${accountId}&before=${id}&before=${id}`,
		`?before=${id}&accountId=${accountId}`,
		`?accountId=%30${accountId.slice(1)}`,
		`?accountId=${accountId}&limit=1`,
		`/${id}?accountId=${accountId}`,
		`/${id.toLowerCase()}`,
		`/${id}/`,
	])
		expect([target, api.get(`${PATH}${target}`)]).toMatchObject([target, INVALID]);
	const { client, router } = api;
	const body = Buffer.from("{}");
	for (const [method, target, sent] of [
		["POST", `?accountId=${accountId}`, undefined],
		["GET", `?accountId=${accountId}`, body],
		["POST", `/${id}`, undefined],
		["DELETE", `/${id}`, undefined],
		["GET", `/${id}`, body],
	] as const)
		expect([
			method,
			target,
			router.dispatch(client.peer, method, `${PATH}${target}`, sent).status,
		]).toEqual([method, target, 400]);
	expect(api.get(`${PATH}-export`)).toMatchObject(NOT_FOUND);
});

it("pages an account's proposals, newest first", () => {
	const known = OutboxPage.parse(page().value).items.length;
	const made = Array.from({ length: 52 - known }, () => propose());
	const all = api.f.session.store
		.read((db) => db.all<{ id: string }>("SELECT id FROM main.outbox"))
		.map(({ id }) => id)
		.sort()
		.reverse();
	expect(all).toHaveLength(52);
	const first = OutboxPage.parse(page().value);
	expect(first.items.map(({ id }) => id)).toEqual(all.slice(0, 50));
	expect(first.nextBefore).toBe(all[49]);
	expect(first.items).toContainEqual(item(made.at(-1) as NativeProposalRecord));
	const rest = OutboxPage.parse(page(`&before=${all[49]}`).value);
	expect(rest.items.map(({ id }) => id)).toEqual(all.slice(50));
	expect(rest.nextBefore).toBeNull();
	// Exactly one full page has no next one.
	const full = OutboxPage.parse(page(`&before=${all[1]}`).value);
	expect(full.items).toHaveLength(50);
	expect(full.nextBefore).toBeNull();
	expect(page(`&before=${all[51]}`)).toMatchObject({ status: 200, value: { items: [] } });
}, 120_000);

it("needs the read right and an open session", async () => {
	const { id, accountId } = propose();
	const paths = [`${PATH}/${id}`, `${PATH}?accountId=${accountId}`];
	api.setRights(1);
	for (const path of paths) expect(api.get(path)).toMatchObject({ status: 200 });
	api.setRights(8);
	for (const path of paths) expect(api.get(path)).toMatchObject(FORBIDDEN);
	api.setRights(31);
	for (const forged of [api.unconfirmed.peer, {}] as never[])
		for (const path of paths) expect(api.get(path, forged)).toMatchObject(FORBIDDEN);
	nativeOutboxContext(api.f.session).close();
	for (const path of paths) expect(api.get(path)).toMatchObject(UNAVAILABLE);
});
