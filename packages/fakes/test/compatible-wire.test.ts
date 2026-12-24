import { describe, expect, it } from "vitest";
import { COMPATIBLE_DRAFT, ollamaChatBody } from "../src/compatible/wire.ts";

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
