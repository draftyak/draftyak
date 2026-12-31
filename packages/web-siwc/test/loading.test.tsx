import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { loadComposition } from "../../../apps/web/src/app/compositions.ts";
import { AiRoutingScreen, startAiModule } from "../../../apps/web/src/index.ts";
import { PLAN_MODE } from "../src/index.ts";
import { button, DISCONNECT, INSTANCE, planHost, planState, text } from "./support/plan.tsx";

const refuse = async () => "refused" as const;
const routing = () => (
	<AiRoutingScreen
		providers={[
			{
				id: INSTANCE,
				name: "DYTEST plan",
				hosted: true,
				mode: PLAN_MODE,
				endpoint: "https://api.openai.com/v1",
				destination: "cloud-consumer-plan",
				model: "dytest-1",
				training: "may-train",
				state: "enabled",
				revision: 1,
			},
		]}
		removed={[]}
		accounts={[]}
		can={{
			approvalWindow: true,
			permissions: true,
			withdraw: true,
			choose: true,
			add: true,
			change: true,
			remove: true,
		}}
		intents={{
			requestPermission: refuse,
			withdrawPermission: refuse,
			chooseProvider: refuse,
			enterKey: refuse,
			addProvider: refuse,
			changeProvider: refuse,
			removeProvider: refuse,
			hideRemoved: () => {},
		}}
	/>
);

afterEach(cleanup);

it("is what the app's own loader brings to its AI screens, once and until the app ends", async () => {
	const { host, readState } = planHost(planState());
	const loaded = loadComposition();
	const stop = startAiModule(() => loaded, host);
	const second = startAiModule(loadComposition, host);
	render(routing());
	screen.getByText("Loading this provider's settings");
	await act(async () => void (await loaded));
	expect(screen.getAllByRole("region", { name: "ChatGPT plan" })).toHaveLength(1);
	screen.getByText("Signed in with ChatGPT. ChatGPT plan usage is on.");
	button(DISCONNECT);
	expect(readState).toHaveBeenCalledOnce();
	expect(text()).not.toMatch(/Loading|couldn't load/);
	act(second);
	button(DISCONNECT);
	act(stop);
	expect(screen.queryByRole("region", { name: "ChatGPT plan" })).toBeNull();
});

it("takes only types from the app, so the app's own state stays one copy", () => {
	const src = path.resolve(import.meta.dirname, "../src");
	const statements = readdirSync(src).flatMap((name) =>
		[...readFileSync(path.join(src, name), "utf8").matchAll(/^(?:import|export)\b[^;]*;/gm)].map(
			([statement]) => statement,
		),
	);
	const app = statements.filter((statement) => /apps\/web|@draftyak\/web"/.test(statement));
	expect(app.length).toBeGreaterThan(0);
	expect(app.filter((statement) => !/^(?:import|export) type \{/.test(statement))).toEqual([]);
});
