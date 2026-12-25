import * as z from "zod";
import { SLACK_CONNECT_SCHEMAS } from "../../src/slack-connect.ts";

export const path = "schemas/slack-connect-v1.schema.json";
export const schema: z.ZodType = z.union(Object.values(SLACK_CONNECT_SCHEMAS)).meta({
	title: "DraftYak Slack connect v1",
	description:
		"The L2 request that hands a Slack app's two tokens to the hub, and the flow view's outer form. Byte caps and admission are in slack-connect-v1.md.",
});
