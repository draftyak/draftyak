import { expect, it } from "vitest";
import {
	createMessagesContractFixture,
	origin,
} from "../fixtures/ai-provider-messages-http/fixture.ts";

it("records the draft body and keeps it readable in the custom response", async () => {
	const body = { messages: [{ role: "user", content: "DYTEST synthetic draft" }] };
	const text = JSON.stringify(body);
	const fixture = createMessagesContractFixture({
		async draftResponse(request) {
			expect(request.bodyUsed).toBe(false);
			return Response.json(await request.json());
		},
	});
	const request = new Request(`${origin}/v1/messages`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: text,
	});
	const response = await fixture.fake.fetch(request);
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual(body);
	expect(fixture.calls).toHaveLength(1);
	expect(fixture.calls[0]?.body).toBe(text);
});
