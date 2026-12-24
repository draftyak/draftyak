import { writeSync } from "node:fs";
import { settleNativeOutboxAttempt } from "../../../src/outbox/settle.ts";
import { claimApprovedSend, readSendClaim } from "../../../src/outbox/verifier.ts";
import { type ChildInput, openHub, ticketFor } from "../settle-hub.ts";

const say = (line: string): void => {
	writeSync(1, `${line}\n`);
};

/** One hub process that sends one item and stops for good at the given stage, until it is killed. */
async function run(input: ChildInput): Promise<void> {
	const stop = (stage: ChildInput["stage"]): void => {
		if (stage !== input.stage) return;
		say(stage);
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120_000);
		process.exit(1);
	};
	const { target, verifier, ledger, storage } = await openHub(input);
	const { ticket, request } = target.write((tx, scope) => {
		const facts = readSendClaim(
				verifier,
				tx,
				scope,
				claimApprovedSend(verifier, tx, scope, input.claim),
			),
			request = ticketFor(facts, input.credentialReference, "slack-token");
		return { request, ticket: storage.insertInTransaction(tx, request) };
	});
	stop("issued");
	const { instanceId, method, url, contentType, headers, body } = request,
		{ dispatch } = ledger.beginDispatch(
			ledger.redeem({ ticket, instanceId, method, url, contentType, headers, body }),
		);
	ledger.prepareDispatchWrite(dispatch);
	say("request");
	stop("requested");
	storage.write((tx) => {
		const row = storage.find(tx, "ticket_id", ticket.id);
		if (!row) throw new Error("DYTEST attempt missing");
		storage.transition(tx, row, "SENT");
		settleNativeOutboxAttempt(target, tx, row.id);
		stop("storing");
	});
	stop("stored");
}

process.once("message", (input: ChildInput) => void run(input));
