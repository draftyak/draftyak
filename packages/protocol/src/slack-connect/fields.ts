import * as z from "zod";
import { secretBody } from "../device-api/secret-body.ts";
import { patterned } from "../entities/common.ts";
import { Ulid } from "../scalars.ts";

const token = (prefix: "xoxp-" | "xapp-", description: string): z.ZodString =>
	patterned(new RegExp(`^${prefix}[!-~]{1,1024}$`), prefix.length + 1024).meta({ description });

export const SlackUserToken: z.ZodString = token(
	"xoxp-",
	"The user token of the owner's own Slack app: visible ASCII, refused rather than trimmed.",
);
export const SlackAppToken: z.ZodString = token(
	"xapp-",
	"The app-level token of the same Slack app: visible ASCII, refused rather than trimmed.",
);

export interface SlackFlowTokensRequest {
	readonly flowId: string;
	readonly userToken: string;
	readonly appToken: string;
}
export const SlackFlowTokensRequest: z.ZodType<SlackFlowTokensRequest> = secretBody({
	flowId: Ulid,
	userToken: SlackUserToken,
	appToken: SlackAppToken,
}).meta({ id: "draftyak.slack-connect.SlackFlowTokensRequest" });

export type SlackFlowView = Readonly<Record<string, unknown>>;
/**
 * For the JSON Schema export. Check a flow view with checkSlackConnectResponse,
 * checkSlackConnectResponseBytes or parseSlackConnectResponseBytes: this record copies its input
 * and drops a "__proto__" member, which the route checks keep.
 */
export const SlackFlowView: z.ZodType<SlackFlowView> = z.record(z.string(), z.unknown()).meta({
	id: "draftyak.slack-connect.SlackFlowView",
	description:
		"The hub's flow view, which carries no token. This contract checks only that it is a JSON object within the cap.",
});
