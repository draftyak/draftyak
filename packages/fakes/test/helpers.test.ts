import { expect, it } from "vitest";
import { createFake } from "../src/index.ts";
import { getWithHost } from "./helpers.ts";

const HOST = "cut.draftyak.example";

it("getWithHost rejects a response cut off after its headers", async () => {
	const short = () => new Response("DYTEST cut", { headers: { "Content-Length": "99" } });
	const listening = await createFake({ fetch: short }, { host: HOST }).listen();
	try {
		await expect(getWithHost(listening, "/", HOST)).rejects.toMatchObject({ code: "ECONNRESET" });
	} finally {
		await listening.close();
	}
});
