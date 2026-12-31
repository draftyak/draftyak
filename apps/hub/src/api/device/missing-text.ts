import type { TLSSocket } from "node:tls";
import type { ChannelServices } from "../../lifecycle/channel-services.ts";
import { requestedMessageBody, TEXT_LATER, TEXT_MISSING } from "../mail-routes.ts";
import type { NativeHttpResponse } from "../native-http.ts";

/** What stays of a request's time to answer it once its text was waited for. */
const ANSWER_MS = 1_000;

/**
 * Lets the message's channel fetch a text that wasn't found, for as long as the device waits for
 * the answer. Undefined when there is nothing to wait for, as for a text that was found: the
 * channel only hears that it was read.
 */
export function fetchMissingText(
	services: ChannelServices | undefined,
	{ path, status }: { readonly path: string; readonly status: number },
	socket: TLSSocket,
	deadline: number,
): Promise<unknown> | undefined {
	const messageId = requestedMessageBody(path);
	if (messageId === undefined) return undefined;
	if (status === 200) services?.opened?.(messageId);
	if (status !== 404 || !services?.open) return undefined;
	const gone = new AbortController();
	const leave = (): void => gone.abort();
	socket.once("close", leave);
	if (socket.destroyed) leave();
	const left = Math.max(0, Math.floor(deadline - performance.now() - ANSWER_MS));
	const signal = AbortSignal.any([gone.signal, AbortSignal.timeout(left)]);
	return services.open(messageId, signal).finally(() => socket.off("close", leave));
}

/** A stored message whose text can't be fetched now isn't gone, so the device may ask again. */
export const finalAnswer = (given: NativeHttpResponse): NativeHttpResponse =>
	given === TEXT_MISSING ? TEXT_LATER : given;
