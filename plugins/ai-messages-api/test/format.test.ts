import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { DraftOutputV1 } from "@draftyak/protocol/draft-output";
import { expect, it } from "vitest";
import { buildRequest, draftFormat, readDraft } from "../src/index.ts";
import { canary, draft, input, message } from "./helpers.ts";

it("sends the shared draft schema, closed and complete", () => {
	const { type, schema } = draftFormat;
	expect(type).toBe("json_schema");
	expect(schema).toEqual(betaZodOutputFormat(DraftOutputV1).schema);
	expect(schema).toMatchObject({ type: "object", additionalProperties: false });
	expect([...(schema.required as string[])].sort()).toEqual(Object.keys(draft).sort());
	expect(buildRequest(input).body.output_config.format).toEqual({ type, schema });
});

it.each([
	["a draft", JSON.stringify(draft)],
	["text that isn't JSON", canary],
	["a draft that breaks off", JSON.stringify(draft).slice(0, -1)],
	["no text", ""],
])("leaves %s as it came", (_name, text) => {
	expect(draftFormat.parse(text)).toBe(text);
});

it("lets the outcome come from the stop reason before the text is read", () => {
	const content = [{ type: "text", text: draftFormat.parse('{"body":') }];
	const outcome = (fields: Record<string, unknown>) =>
		readDraft(message({ content, ...fields }), ["c1"]).kind;
	expect(outcome({ stop_reason: "refusal" })).toBe("refusal");
	expect(outcome({ stop_reason: "max_tokens" })).toBe("truncated");
	expect(outcome({ stop_reason: "end_turn" })).toBe("invalid");
});
