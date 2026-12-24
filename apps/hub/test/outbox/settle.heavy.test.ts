import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { ApprovedItem } from "./claim-fixture.ts";
import type { Sends } from "./settle-fixture.ts";
import type { ChildInput, HubInput } from "./settle-hub.ts";

requireLoopbackNetworkGuard();
const { closeFixture } = await import("../identity/challenges-fixture.ts");
const { approve, version } = await import("./claim-fixture.ts");
const { approveItem, credential, draftOf, proposeAgain, record, sends } = await import(
	"./settle-fixture.ts"
);
const { openHub, ticketFor } = await import("./settle-hub.ts");
const { claimApprovedSend } = await import("../../src/outbox/verifier.ts");

const open: Sends[] = [];
afterEach(async () => {
	for (const { f, storage } of open.splice(0)) {
		storage.destroy();
		await closeFixture(f);
	}
});

/** Runs a hub process until it reports its stage, kills it there and returns what it said. */
async function killAt(dir: string, input: ChildInput): Promise<readonly string[]> {
	const child = spawn(
			process.execPath,
			[fileURLToPath(new URL("./fixtures/settle-child.ts", import.meta.url))],
			{
				stdio: ["ignore", "pipe", "pipe", "ipc"],
				serialization: "advanced",
				windowsHide: true,
				env: { SystemRoot: process.env.SystemRoot, TEMP: dir, TMP: dir, NO_COLOR: "1" },
			},
		),
		closed = new Promise<NodeJS.Signals | null>((resolve) =>
			child.once("close", (_, signal) => resolve(signal)),
		);
	let said = "",
		failure = "";
	child.stderr?.on("data", (chunk: Buffer) => {
		failure += chunk;
	});
	child.stdout?.on("data", (chunk: Buffer) => {
		said += chunk;
		if (said.split("\n").includes(input.stage)) child.kill("SIGKILL");
	});
	child.send(input);
	const signal = await closed;
	expect(failure).toBe("");
	expect(signal).toBe("SIGKILL");
	return said.trim().split("\n");
}

it.each([
	{
		stage: "issued",
		requests: 0,
		attempt: "NEEDS_REAPPROVAL",
		item: { state: "NEEDS_REAPPROVAL", stateReason: "policy" },
	},
	{ stage: "requested", requests: 1, attempt: "UNKNOWN", item: { state: "UNKNOWN" } },
	{ stage: "storing", requests: 1, attempt: "UNKNOWN", item: { state: "UNKNOWN" } },
	{ stage: "stored", requests: 1, attempt: "SENT", item: { state: "SENT" } },
] as const)(
	"a hub killed at '$stage' agrees with itself after the restart and sends nothing twice",
	async ({ stage, requests, attempt, item: ended }) => {
		const seed = randomBytes(32),
			s = await sends(Uint8Array.from(seed));
		open.push(s);
		const { f } = s,
			item = await approve(f, "now", { channel: "chat" }),
			credentialReference = credential(s, item.binding.accountId, "slack-token"),
			facts = f.target.write((tx) =>
				f.providers?.facts(tx, item.binding, f.revisions.currentInTransaction(tx, item.binding)),
			);
		if (!facts) throw new Error("DYTEST provider facts missing");
		const hub = (): HubInput => ({
				filename: f.native.filename,
				seed: Uint8Array.from(seed),
				wall: f.time.wall,
				facts,
			}),
			sent: string[] = [],
			run = async (claimed: Pick<ApprovedItem, "input">, until: ChildInput["stage"]) => {
				const said = await killAt(f.native.dir, {
					...hub(),
					stage: until,
					claim: claimed.input,
					credentialReference,
				});
				sent.push(...said.filter((line) => line === "request"));
			};
		await run(item, stage);
		expect(sent).toHaveLength(requests);

		const again = await openHub(hub());
		try {
			expect(again.ended).toBe(stage === "stored" ? 0 : 1);
			expect(again.ledger.getAttempt(item.id)?.state).toBe(attempt);
			expect(again.target.write((tx) => again.target.get(tx, item.id))).toMatchObject(ended);
			const { draft, lockId } = again.revisions.current(item.binding);
			expect({ state: draft.state, locked: lockId !== null }).toEqual({
				state: stage === "stored" ? "sent" : "open",
				locked: attempt === "UNKNOWN",
			});
			for (const input of [item.input, { ...item.input, version: version(f, item.id) }])
				expect(() =>
					again.target.write((tx, scope) => claimApprovedSend(again.verifier, tx, scope, input)),
				).toThrow();
			const { snapshot, contentHash, flagsHash } = record(s, item.id);
			expect(() =>
				again.storage.write((tx) =>
					again.storage.insertInTransaction(
						tx,
						ticketFor(
							{
								...item,
								item: {
									id: item.id,
									accountId: item.binding.accountId,
									snapshot,
									contentHash,
									flagsHash,
								},
							} as unknown as Parameters<typeof ticketFor>[0],
							credentialReference,
							"slack-token",
						),
					),
				),
			).toThrow("Send ticket unavailable");
		} finally {
			again.close();
		}
		if (attempt !== "NEEDS_REAPPROVAL") {
			expect(() => proposeAgain(s, item)).toThrow();
			return;
		}
		// Nothing went out, so the owner can approve the draft again, and only then it is sent, once.
		const id = proposeAgain(s, item);
		await approveItem(s, id);
		f.time.wall = Number(record(s, id).notBefore);
		await run({ input: { ...item.input, outboxId: id, version: version(f, id) } }, "stored");
		expect(sent).toHaveLength(1);
		expect(record(s, id).state).toBe("SENT");
		expect(draftOf(s, item).draft.state).toBe("sent");
	},
);
