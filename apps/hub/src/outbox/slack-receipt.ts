import { channelId, data, keys, slackTimestamp } from "../channels/slack/validation.ts";

/** The canonical form of the longest channel ID and timestamp takes 78 bytes. */
export const MAX_SLACK_RECEIPT_BLOB_BYTES = 256;

/** Where Slack put the message: DATA that grants no approval, account, dispatch or retry authority. */
export interface NativeSlackSendReceiptData {
	readonly channelId: string;
	readonly ts: string;
}

/** Capture a detached receipt without invoking caller accessors. */
export function captureNativeSlackSendReceiptData(input: unknown): NativeSlackSendReceiptData {
	const receipt = data(input);
	keys(receipt, ["channelId", "ts"]);
	return Object.freeze({
		channelId: channelId(receipt.channelId),
		ts: slackTimestamp(receipt.ts),
	});
}
