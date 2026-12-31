import { type GmailLimitAnswer, gmailLimit } from "@draftyak/gmail-mutations";
import { parseStrict } from "@draftyak/protocol/jcs";
import { MAX_INLINE_BYTES, ProviderId } from "@draftyak/protocol/normalized-change";
import { type ChannelPluginDefinition, PluginError } from "@draftyak/sdk";
import { GMAIL_SEND_URL } from "./boundary.ts";

async function jsonAnswer(response: Response, signal: AbortSignal): Promise<unknown> {
	const reader = response.body?.getReader();
	if (!reader) throw new PluginError("SEND_UNCERTAIN");
	let complete = false;
	let cancellation: Promise<void> | undefined;
	const cancel = (): Promise<void> => {
		cancellation ??= reader.cancel().catch(() => {});
		return cancellation;
	};
	const abort = (): void => {
		void cancel();
	};
	signal.addEventListener("abort", abort, { once: true });
	try {
		const chunks: Uint8Array[] = [];
		let size = 0;
		while (true) {
			if (signal.aborted) throw new PluginError("SEND_UNCERTAIN");
			const next = await reader.read();
			if (signal.aborted) throw new PluginError("SEND_UNCERTAIN");
			if (next.done) {
				complete = true;
				break;
			}
			size += next.value.byteLength;
			if (size > MAX_INLINE_BYTES) throw new PluginError("SEND_UNCERTAIN");
			chunks.push(Uint8Array.from(next.value));
		}
		const bytes = new Uint8Array(size);
		let offset = 0;
		for (const chunk of chunks) {
			bytes.set(chunk, offset);
			offset += chunk.byteLength;
		}
		return parseStrict(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	} finally {
		signal.removeEventListener("abort", abort);
		if (!complete) await cancel();
		if (cancellation) await cancellation;
		reader.releaseLock();
	}
}

function sentId(value: unknown): string {
	if (value === null || typeof value !== "object" || Array.isArray(value))
		throw new PluginError("SEND_UNCERTAIN");
	const id = ProviderId.safeParse(Object.getOwnPropertyDescriptor(value, "id")?.value);
	if (!id.success) throw new PluginError("SEND_UNCERTAIN");
	return id.data;
}

/** Forwards an already rendered request; the host enforces the supplied send ticket. */
export const gmailSend: ChannelPluginDefinition["send"] = async (args, context) => {
	if (args.method !== "POST" || args.url !== GMAIL_SEND_URL) throw new PluginError("INVALID_INPUT");
	let limit: GmailLimitAnswer | undefined;
	try {
		if (context.signal.aborted) throw new PluginError("SEND_UNCERTAIN");
		const response = await context.fetch(args.url, {
			method: args.method,
			headers: { "Content-Type": args.contentType },
			body: args.body,
			sendTicket: context.sendTicket,
			signal: context.signal,
		});
		if (response.ok) {
			const providerId = sentId(await jsonAnswer(response, context.signal));
			return Object.freeze({ message: Object.freeze({ kind: "email" as const, providerId }) });
		}
		if (response.status === 403 || response.status === 429)
			limit = gmailLimit(
				response.status,
				response.headers.get("retry-after"),
				await jsonAnswer(response, context.signal).catch(() => undefined),
			);
		else await response.body?.cancel().catch(() => {});
	} catch {}
	// A failed reply does not establish whether the one attempted send took effect, even when it
	// names a limit. The kind and the wait only inform the host, which alone decides on a retry.
	throw new PluginError(
		"SEND_UNCERTAIN",
		limit === undefined
			? {}
			: {
					detail: limit.limit,
					...(limit.retryAfterMs === undefined ? {} : { retryAfterMs: limit.retryAfterMs }),
				},
	);
};
