import { expect, it } from "vitest";
import { acceptsDraft } from "../src/compatible/request.ts";

const model = "dytest-model:1";
const body = JSON.stringify({
	model,
	messages: [
		{ role: "system", content: "DYTEST system" },
		{ role: "user", content: "DYTEST user" },
	],
	response_format: { type: "json_object" },
	stream: true,
	stream_options: { include_usage: true },
});

it.each([
	["standard JSON media type", "application/json", true],
	["ASCII whitespace", 'Application/JSON \t;\tcharset =\t"UTF-8"', true],
	["nonbreaking space before delimiter", "application/json\u00a0; charset=utf-8", false],
	["nonbreaking space in parameter", "application/json; charset=\u00a0utf-8", false],
])("handles %s in a synthetic draft request", async (_description, contentType, accepted) => {
	const request = new Request("https://compatible.draftyak.example/v1/chat/completions", {
		method: "POST",
		headers: { "content-type": contentType },
		body,
	});

	expect(await acceptsDraft(request, "chat", model)).toBe(accepted);
});
