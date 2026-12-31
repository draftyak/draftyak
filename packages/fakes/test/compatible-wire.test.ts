import { describe, expect, it } from "vitest";
import {
	COMPATIBLE_DRAFT,
	COMPATIBLE_MODEL,
	chatCompletionStream,
	ollamaChatBody,
	ollamaChatStream,
} from "../src/compatible/wire.ts";

describe("Ollama reply fixtures", () => {
	it("uses the synthetic draft when content is omitted", () => {
		expect(ollamaChatBody()).toMatchObject({
			message: { role: "assistant", content: JSON.stringify(COMPATIBLE_DRAFT) },
		});
	});

	it.each([null, ""])("preserves explicit content %j on the wire", (content) => {
		const reply = JSON.parse(JSON.stringify(ollamaChatBody({ content })));
		expect(reply).toMatchObject({ message: { role: "assistant", content } });
	});
});

describe("streamed reply fixtures", () => {
	const content = "DYTEST caf\u00e9 \u{1f98a}";
	const shared = {
		id: "chatcmpl-dytest",
		model: COMPATIBLE_MODEL,
		object: "chat.completion.chunk",
	};

	it("sends a chat completion as events, its text in whole characters", () => {
		const events = chatCompletionStream({ content, refusal: "DYTEST refusal" }, 4);
		expect(events.at(-1)).toBe("data: [DONE]\n\n");
		const sent = events.slice(0, -1).map((event) => {
			const [, data = ""] = /^data: (.+)\n\n$/.exec(event) ?? [];
			return JSON.parse(data);
		});
		const part = (delta: unknown, finish_reason: unknown = null) => ({
			...shared,
			choices: [{ index: 0, delta, finish_reason }],
		});
		expect(sent).toEqual([
			part({ role: "assistant", content: null }),
			part({ content: "DYTE" }),
			part({ content: "ST c" }),
			part({ content: "af\u00e9 " }),
			part({ content: "\u{1f98a}" }),
			part({ refusal: "DYTEST refusal" }),
			part({}, "stop"),
			{
				...shared,
				choices: [],
				usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
			},
		]);
		expect(chatCompletionStream({ content: null, usage: null })).toHaveLength(3);
	});

	it("sends an Ollama reply as lines, the last with what ends it", () => {
		const lines = ollamaChatStream({ content, doneReason: "length" }, 2).map((line) => {
			expect(line.endsWith("\n")).toBe(true);
			return JSON.parse(line);
		});
		const part = (text: string) => ({
			model: COMPATIBLE_MODEL,
			message: { role: "assistant", content: text },
			done: false,
		});
		expect(lines).toEqual([
			part("DYTEST "),
			part("caf\u00e9 \u{1f98a}"),
			{ ...ollamaChatBody({ content: "" }), done_reason: "length" },
		]);
		expect(ollamaChatStream({ content: "" })).toHaveLength(1);
	});
});
