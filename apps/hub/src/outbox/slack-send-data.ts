import type { HeaderList } from "@draftyak/protocol/hash";
import { parseStrict } from "@draftyak/protocol/jcs";
import { data } from "../channels/slack/validation.ts";
import { classifySlackSend, type SlackSendResult } from "./classifiers/slack.ts";

/** One complete, bounded answer to a dispatched chat.postMessage request. */
export interface NativeSlackSendAnswer {
	readonly status: number;
	readonly headers: HeaderList;
	readonly body: Uint8Array;
}

export const AMBIGUOUS_SLACK_SEND: SlackSendResult = Object.freeze({
	state: "UNKNOWN",
	reason: "ambiguous",
});

function json(bytes: Uint8Array): unknown {
	try {
		return parseStrict(bytes);
	} catch {
		return undefined;
	}
}

/** The channel that an approved request posts to. */
export function requestedSlackChannel(request: Uint8Array): unknown {
	return data(json(request)).channel;
}

/** What an answer proves about the approved request it belongs to. It is DATA and starts nothing. */
export function decodeSlackSendAnswer(
	request: Uint8Array,
	answer: NativeSlackSendAnswer,
	now: number,
	deliverBy: number,
): SlackSendResult {
	const { status, headers } = answer,
		body = json(answer.body) as { readonly ok?: unknown } | null | undefined;
	// Neither a 408 nor a 429 that confirms the post proves that Slack posted nothing, so both lead to
	// a check instead of another try.
	if (status === 408 || (status === 429 && body?.ok === true)) return AMBIGUOUS_SLACK_SEND;
	try {
		return Object.freeze(
			classifySlackSend({
				channelId: requestedSlackChannel(request),
				now,
				deliverBy,
				retryAttempt: 0,
				observation: {
					kind: "response",
					status,
					body,
					retryAfter: headers.find(([name]) => name === "retry-after")?.[1],
				},
			}),
		);
	} catch {
		return AMBIGUOUS_SLACK_SEND;
	}
}
