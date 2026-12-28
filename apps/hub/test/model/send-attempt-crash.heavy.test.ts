import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import type { NativeProposalFacts } from "../../src/outbox/propose.ts";
import type { SendAttemptState } from "../../src/outbox/ticket-storage.ts";
import type { SqlReader } from "../../src/store/store.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { ApprovedItem } from "../outbox/claim-fixture.ts";
import type { SendAttemptChildInput } from "./fixtures/send-attempt-crash-child.ts";
import type { SendingHub, SendingHubInput, Step } from "./send-attempt-hub.ts";

requireLoopbackNetworkGuard();
const { closeFixture } = await import("../identity/challenges-fixture.ts");
const { approveEarly, setWall } = await import("../outbox/claim-fixture.ts");
const { credential, credentialOf } = await import("../outbox/claim-port-fixture.ts");
const { sends } = await import("../outbox/settle-fixture.ts");
const { createTlsFixture } = await import("../plugins/broker/tls-fixture.ts");
const { nativeBinding } = await import("../store/helpers.ts");
const { startSendingHub } = await import("./send-attempt-hub.ts");
const { MasterKey } = await import("../../src/kernel/master-key.ts");
const { openEncrypted } = await import("../../src/store/open.ts");

const CHILD = fileURLToPath(new URL("./fixtures/send-attempt-crash-child.ts", import.meta.url)),
	PRELOAD = fileURLToPath(new URL("../helpers/loopback-preload.cjs", import.meta.url)),
	SECOND = 1_000,
	MINUTE = 60_000,
	seed = randomBytes(32),
	cleanup: (() => unknown)[] = [];
type Kind = ApprovedItem["kind"];
let tls: Awaited<ReturnType<typeof createTlsFixture>>,
	approved: Record<Kind, Awaited<ReturnType<typeof approvedHub>>>;
beforeAll(async () => {
	tls = await createTlsFixture(["gmail.googleapis.com"]);
	approved = { now: await approvedHub("now"), at: await approvedHub("at") };
});
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});
afterAll(() => void tls?.key.fill(0));

/** The file of a hub with an approved mail, and a scheduled one of another account that is due later. */
async function approvedHub(kind: Kind) {
	const s = await sends(Uint8Array.from(seed)),
		{ f, vault, storage } = s,
		{ store } = f.native,
		facts: NativeProposalFacts[] = [];
	try {
		const first = await approveEarly(f, kind);
		// Two scheduled mails would be due in the same minute.
		if (kind === "at") setWall(f, f.time.wall + MINUTE);
		const second = await approveEarly(f, "at");
		for (const [name, item] of Object.entries({ first, second })) {
			store.write((tx) =>
				vault.createInTransaction(
					tx,
					credentialOf(item),
					credential("email", `DYTEST-token-${name}`),
				),
			);
			const known = f.target.write((tx) =>
				f.providers?.facts(tx, item.binding, f.revisions.currentInTransaction(tx, item.binding)),
			);
			if (known) facts.push(known);
		}
		store.checkpoint();
		return { first, second, facts, file: readFileSync(f.native.filename) };
	} finally {
		storage.destroy();
		await closeFixture(f);
	}
}

/** The mail provider on this machine. It notes the account of each request, and says nothing at the step. */
async function provide(step?: Step) {
	const requests: string[] = [],
		reached = Promise.withResolvers<void>(),
		silent = { method: step === "requested" ? "POST" : step === "answered" ? "GET" : undefined },
		server = createServer({ key: tls.key, cert: tls.cert }, (request, response) => {
			const account = request.headers.authorization?.replace("Bearer DYTEST-token-", "");
			requests.push(`${request.method} ${account}`);
			request.on("error", () => undefined).resume();
			request.once("end", () => {
				if (request.method === silent.method) {
					reached.resolve();
					return;
				}
				response.setHeader("content-type", "application/json").end(
					JSON.stringify({
						id: `DYTEST-${account}`,
						...(request.method === "GET" && {
							threadId: "DYTEST-thread",
							internalDate: "1800000000000",
							labelIds: ["SENT"],
							sizeEstimate: 321,
							payload: { headers: [{ name: "Message-ID", value: "<DYTEST@example.test>" }] },
						}),
					}),
				);
			});
		}).on("tlsClientError", () => undefined);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	cleanup.push(async () => {
		const closed = once(server, "close");
		server.close();
		server.closeAllConnections();
		await closed;
	});
	return {
		requests,
		reached: reached.promise,
		silent,
		port: (server.address() as AddressInfo).port,
	};
}

/** Runs a hub process and kills it once it has come to its step. Without a step it ends by itself. */
async function runProcess(input: SendAttemptChildInput, reached: Promise<void>) {
	const env: NodeJS.ProcessEnv = { NODE_ENV: "test", VITEST: "true", NO_COLOR: "1" },
		folder = path.dirname(input.filename);
	for (const name of ["SystemRoot", "WINDIR"])
		if (process.env[name] !== undefined) env[name] = process.env[name];
	for (const name of ["TEMP", "TMP", "TMPDIR"]) env[name] = folder;
	const child = spawn(process.execPath, ["--require", PRELOAD, CHILD], {
			env,
			stdio: ["ignore", "pipe", "pipe", "ipc"],
			serialization: "advanced",
			windowsHide: true,
		}),
		closed = once(child, "close"),
		kill = () => child.kill("SIGKILL");
	let failure = "";
	cleanup.push(() => {
		kill();
		return closed;
	});
	child.stderr?.setEncoding("utf8").on("data", (text: string) => {
		failure += text;
	});
	createInterface({ input: child.stdout as Readable }).on("line", (line) => {
		if (line === input.step) kill();
		else failure += line;
	});
	void reached.then(kill);
	child.send(input);
	const [code, signal] = await closed;
	return { code, signal, failure };
}

async function start(input: SendingHubInput): Promise<SendingHub> {
	const hub = await startSendingHub(input);
	cleanup.push(hub.stop);
	return hub;
}
/** What the process has stored, read from a copy so that the restart finds the files as they were left. */
function left(filename: string, { id }: ApprovedItem): unknown {
	const folder = path.dirname(filename),
		copy = `${folder}-copy`;
	cpSync(folder, copy, { recursive: true });
	const key = new MasterKey(Uint8Array.from(seed)),
		db = openEncrypted({ filename: path.join(copy, path.basename(filename)), nativeBinding }, key);
	try {
		return db
			.prepare(
				`SELECT (SELECT state FROM native_send_attempts WHERE outbox_id=outbox.id) AS attempt,
				 state AS item,(SELECT COUNT(*) FROM native_gmail_send_receipts) AS receipts
				 FROM outbox WHERE id=?`,
			)
			.get(id);
	} finally {
		db.close();
		key.destroy();
	}
}
/** The mail as a running hub reads it, with the log of its one attempt. The whole log is checked. */
function look(hub: SendingHub, { id, binding }: ApprovedItem) {
	const item = hub.target.write((tx) => hub.target.get(tx, id)),
		{ draft, lockId } = hub.revisions.current(binding),
		send = hub.ledger.getGmailSend(id);
	return {
		attempt: send?.attempt.state,
		receipt: send?.receipt?.message.providerId,
		item: item?.state,
		reason: item?.stateReason,
		draft: draft.state,
		locked: lockId !== null,
		log: hub.store.read((db) => {
			hub.audit.verify(db);
			return db
				.all<{ action: string }>(
					"SELECT action FROM main.audit_events WHERE action LIKE 'send.%' AND json_extract(refs,'$.outbox')=? ORDER BY seq",
					[id],
				)
				.map(({ action }) => action.slice("send.".length));
		}),
	};
}
/** Neither the old ticket nor a new claim sends the mail, although both would still be in time. */
async function expectNoSecondSend(
	{ storage, ledger, claims, clock }: SendingHub,
	{ id, binding, notBefore, deliverBy }: ApprovedItem,
): Promise<void> {
	const request = storage.read((db) => {
		const row = storage.find(db, "outbox_id", id);
		if (!row) throw new Error("DYTEST attempt missing");
		const { ticket, headers } = storage.payload(row),
			{ instanceId, method, url, contentType } = ticket;
		return { ticket, instanceId, method, url, contentType, headers, body: row.body };
	});
	expect(clock.wall).toBeLessThan(Math.min(request.ticket.exp, deliverBy));
	expect(() => ledger.redeem(request)).toThrow(
		expect.objectContaining({ reason: "TICKET_UNKNOWN" }),
	);
	await expect(
		claims.claim(
			{
				outboxId: id,
				accountId: binding.accountId,
				from: "APPROVED",
				window: { notBefore, deliverBy },
				second: null,
				checked: { early: notBefore, late: notBefore },
				newestInbound: null,
			},
			new AbortController().signal,
		),
	).resolves.toEqual({ kind: "refused", reason: "fenced" });
}
/** Every table of the hub. */
const tables = (hub: SendingHub): unknown =>
	hub.store.read((db: SqlReader) =>
		db
			.all<{ name: string }>(
				"SELECT name FROM main.sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
			)
			.map(({ name }) => [name, db.all(`SELECT * FROM main."${name}" ORDER BY 1`)]),
	);

const POST = "POST first",
	GET = "GET first",
	unsent = {
		attempt: "NEEDS_REAPPROVAL",
		item: "NEEDS_REAPPROVAL",
		reason: "policy",
		draft: "open",
		locked: false,
	},
	// It may have gone out, so its draft stays locked.
	unknown = { attempt: "UNKNOWN", item: "UNKNOWN", reason: null, draft: "open", locked: true },
	sent = { attempt: "SENT", item: "SENT", reason: null, draft: "sent", locked: false };

interface Expected {
	readonly step?: Step;
	/** What the process has stored, and what it has asked the provider. */
	readonly attempt: SendAttemptState;
	readonly log: readonly string[];
	readonly requests: readonly string[];
	/** What the restart makes of it, for good. */
	readonly end: typeof unsent | typeof unknown | typeof sent;
}
async function sendAndRestart(
	{ step, attempt, log, requests, end }: Expected,
	kind: Kind = "now",
): Promise<void> {
	const { first, second, facts, file } = approved[kind],
		folder = mkdtempSync(path.join(realpathSync(os.tmpdir()), "draftyak-send-crash-")),
		filename = path.join(folder, "hub", "hub.db"),
		provider = await provide(step),
		input = (wall: number): SendingHubInput => ({
			filename,
			seed: Uint8Array.from(seed),
			wall,
			facts,
			ca: tls.ca,
			port: provider.port,
		});
	cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
	mkdirSync(path.dirname(filename));
	writeFileSync(filename, file);
	expect(
		await runProcess({ ...input(first.notBefore), ...(step && { step }) }, provider.reached),
	).toEqual(
		step ? { code: null, signal: "SIGKILL", failure: "" } : { code: 0, signal: null, failure: "" },
	);
	// Only a killed hub leaves a write-ahead log for the next start.
	expect(existsSync(`${filename}-wal`)).toBe(step !== undefined);
	const ended = attempt === "SENT";
	expect(left(filename, first)).toEqual({
		attempt,
		item: ended ? "SENT" : "SENDING",
		receipts: ended ? 1 : 0,
	});
	expect(provider.requests).toEqual(requests);

	provider.silent.method = undefined;
	const again = await start(input(first.notBefore + 10 * SECOND)),
		result = {
			...end,
			receipt: ended ? "DYTEST-first" : undefined,
			log: [...log, end.attempt.toLowerCase()],
		};
	expect(again.ended).toBe(ended ? 0 : 1);
	expect(look(again, first)).toEqual(result);
	expect(look(again, second)).toMatchObject({ item: "SCHEDULED", locked: true, log: [] });
	await expectNoSecondSend(again, first);
	await again.run(20 * MINUTE);
	expect(look(again, first)).toEqual(result);
	expect(look(again, second)).toMatchObject({ ...sent, receipt: "DYTEST-second" });
	expect(again.trouble).toEqual([]);
	const all = [...requests, "POST second", "GET second"];
	expect(provider.requests).toEqual(all);
	const stored = tables(again),
		{ wall } = again.clock;
	expect(await again.stop()).toMatchObject({ drained: true, failures: 0 });

	const last = await start(input(wall));
	expect(last.ended).toBe(0);
	await last.run(10 * MINUTE);
	expect(tables(last)).toEqual(stored);
	expect(last.trouble).toEqual([]);
	expect(provider.requests).toEqual(all);
}

const redeemed = ["issued", "redeemed"],
	sending = [...redeemed, "sending"],
	kills: readonly (Expected & { readonly step: Step })[] = [
		{ step: "issued", attempt: "ISSUED", log: ["issued"], requests: [], end: unsent },
		{ step: "redeemed", attempt: "REDEEMED", log: redeemed, requests: [], end: unsent },
		{ step: "sending", attempt: "SENDING", log: sending, requests: [], end: unknown },
		{ step: "requested", attempt: "SENDING", log: sending, requests: [POST], end: unknown },
		{ step: "answered", attempt: "SENDING", log: sending, requests: [POST, GET], end: unknown },
		{ step: "storing", attempt: "SENDING", log: sending, requests: [POST, GET], end: unknown },
		{ step: "stored", attempt: "SENT", log: sending, requests: [POST, GET], end: sent },
	];
it.each(kills)("a mail goes out at most once when its hub is killed at '$step'", (expected) =>
	sendAndRestart(expected),
);
// One step for each way it can end.
it.each(kills.filter(({ step }) => ["issued", "requested", "stored"].includes(step)))(
	"a scheduled mail goes out at most once when its hub is killed at '$step'",
	(expected) => sendAndRestart(expected, "at"),
);
it("a mail goes out exactly once when nothing kills its hub", () =>
	sendAndRestart({ attempt: "SENT", log: sending, requests: [POST, GET], end: sent }));
