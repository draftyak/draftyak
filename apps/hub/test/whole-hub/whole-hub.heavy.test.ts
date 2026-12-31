import { existsSync } from "node:fs";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import type { Box } from "./box.ts";
import type { Stage } from "./stage.ts";

let stage: Stage;
let box: Box;
beforeAll(async () => {
	const { buildStage } = await import("./stage.ts");
	stage = await buildStage();
}, 120_000);
afterEach(async () => {
	if (!box) return;
	await box.close();
	expect(existsSync(box.folder)).toBe(false);
});
afterAll(() => stage?.remove());

const CLEAN = { how: "exit 0", errors: "", output: [] };

it("starts new, connects a mailbox with the owner's PIN and still has it after a restart", async () => {
	const { openBox } = await import("./box.ts");
	const { MAILBOX } = await import("./google.ts");
	box = await openBox(stage);

	await box.step("the first start", () => box.start(stage.gmail));
	const status = await box.step("pairing the app and choosing a PIN", () => box.pair());
	expect(status).toMatchObject({ confirmed: true, testUpstreams: true });

	const plugin = await box.step("offering the Gmail plugin", () => box.offered());
	const install = await box.step("approving the Gmail plugin", () =>
		box.approve("plugin.install", plugin),
	);
	expect(install.subject).toMatchObject({ pluginId: "channel-gmail" });

	const flow = await box.step("signing in at Google", () => box.signIn());
	expect(flow).toMatchObject({ phase: "review" });
	const connect = await box.step("approving the mailbox", () =>
		box.approve("account.connect", [flow.accountId]),
	);
	expect(connect.subject).toMatchObject({ address: MAILBOX, mode: "full" });
	expect(await box.flow()).toMatchObject({ phase: "connected" });
	expect(await box.step("the first stop", () => box.stop())).toEqual(CLEAN);

	await box.step("the second start", () => box.start());
	const accounts = await box.step("listing the accounts", () => box.ok("GET", "/api/v1/accounts"));
	expect(accounts).toMatchObject({
		accounts: [{ account: { id: flow.accountId, address: MAILBOX, status: "active" } }],
	});
	expect(await box.step("the second stop", () => box.stop())).toEqual(CLEAN);
}, 600_000);
