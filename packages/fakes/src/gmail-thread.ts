import type { GmailMessageSeed } from "./gmail/state.ts";
import { MAX_GMAIL_MESSAGES } from "./gmail/wire.ts";

/**
 * Build a deterministic synthetic conversation for FakeGmail. Each reply addresses
 * the first message. Distinct thread numbers can be seeded into the same mailbox.
 */
export function gmailThreadSeeds(threadNumber: number, messageCount: number): GmailMessageSeed[] {
	if (!Number.isSafeInteger(threadNumber) || threadNumber < 1)
		throw new RangeError("threadNumber must be a positive safe integer");
	if (!Number.isInteger(messageCount) || messageCount < 1 || messageCount > MAX_GMAIL_MESSAGES)
		throw new RangeError(`messageCount must be between 1 and ${MAX_GMAIL_MESSAGES}`);

	const threadId = `DYTEST-thread-${threadNumber}`;
	const root = `<${threadId}-1@mail.example>`;
	const firstDate = Date.UTC(2025, 0, 1);
	const seeds: GmailMessageSeed[] = [];
	for (let sequence = 1; sequence <= messageCount; sequence++) {
		const id = `${threadId}-${sequence}`;
		const internalDate = firstDate + (sequence - 1) * 60_000;
		const headers = [
			"From: sender@mail.example",
			"To: inbox@mail.example",
			`Date: ${new Date(internalDate).toUTCString()}`,
			`Message-ID: <${id}@mail.example>`,
			`Subject: ${sequence === 1 ? "" : "Re: "}DYTEST conversation ${threadNumber}`,
		];
		if (sequence > 1) headers.push(`In-Reply-To: ${root}`, `References: ${root}`);
		const raw = Buffer.from([...headers, "", `DYTEST message ${sequence}`, ""].join("\r\n"));
		seeds.push({ id, threadId, raw, internalDate });
	}
	return seeds;
}
