import * as z from "zod";
import { INBOX_API_SCHEMAS } from "../../src/inbox-api.ts";

export const path = "schemas/inbox-api-v1.schema.json";
export const schema: z.ZodType = z.union(Object.values(INBOX_API_SCHEMAS)).meta({
	title: "DraftYak inbox API v1",
	description:
		"Pages of conversations, messages, drafts and send proposals, and the answers to starting, " +
		"saving, sending and discarding a draft.",
});
