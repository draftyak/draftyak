import "../../../apps/web/src/app/jitless-schemas.ts";
import "../../../apps/web/src/app/application.css";
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { type AppView, AppFrame } from "../../../apps/web/src/app/AppFrame.tsx";
import { loadComposition } from "../../../apps/web/src/app/compositions.ts";
import {
	AiDraftingScreen,
	type AiDraftingScreenProps,
	AiRoutingScreen,
	type AiRoutingScreenProps,
	openAddProvider,
	startAiModule,
} from "../../../apps/web/src/index.ts";
import { instanceStateReader } from "../../../apps/web/src/platform/instance-state.ts";
import type { SiwcState } from "../../protocol-siwc/src/siwc-state.ts";

/** What a test sets before the page starts. */
export interface PlanSetup {
	readonly state: SiwcState;
	readonly screen: "routing" | "drafting";
	/** A page without the desktop app, which can't approve anything. */
	readonly browser?: boolean;
	/** The module isn't there. */
	readonly missing?: boolean;
	/** Why the last draft failed. */
	readonly failure?: string;
}
export interface PlanScript {
	/** Every request and native call, in order. */
	readonly calls: readonly string[];
	/** What the hub says from now on. */
	answer(state: SiwcState): void;
}
declare global {
	interface Window {
		readonly planSetupForTest: PlanSetup;
		readonly planForTest: PlanScript;
	}
}

const id = (value: number): string => String(value).padStart(26, "0");
const INSTANCE = id(11);
const setup = window.planSetupForTest;
const calls: string[] = [];
let state = setup.state;

const platform = {
	async fetch(request: Request): Promise<Response> {
		calls.push(`${request.method} ${new URL(request.url).pathname}`);
		return new Response(JSON.stringify(state));
	},
};
const note = async (call: string): Promise<void> => void calls.push(call);
const done = async (call: string) => {
	await note(call);
	return "done" as const;
};

const provider = { id: INSTANCE, name: "DYTEST helper", mode: "siwc" };
const account = {
	channel: "email",
	id: id(1),
	alias: "personal",
	status: "active",
	address: "owner@example.test",
} as AiRoutingScreenProps["accounts"][number]["account"];
const thread = {
	conversation: {
		channel: "email",
		id: id(21),
		accountId: account.id,
		workspaceId: null,
		assigneeUserId: null,
		archived: false,
		read: false,
		lastMessageAt: 0,
		threadId: "DYTEST-thread",
		subject: { untrusted: true, text: "DYTEST Lunch on Friday" },
		labelIds: [],
	},
	lastAttempt:
		setup.failure === undefined
			? null
			: {
					id: id(41),
					startedBy: "owner",
					provider: { ...provider, model: "dytest-1" },
					result: { status: "failed", reason: setup.failure, providerText: null },
				},
	automaticRefusal: null,
} as AiDraftingScreenProps["thread"];

function Page() {
	const [view, setView] = useState<AppView>("providers");
	return (
		<AppFrame activeView={view} onNavigate={setView}>
			{setup.screen === "routing" ? (
				<AiRoutingScreen
					providers={[
						{
							...provider,
							hosted: true,
							endpoint: "https://api.openai.com/v1",
							destination: "cloud-consumer-plan",
							model: "dytest-1",
							training: "no-train",
							state: "enabled",
							revision: 1,
						},
					]}
					removed={[]}
					accounts={[{ account, routing: null }]}
					// Only the plan's part has controls before the first provider to add.
					can={{
						approvalWindow: setup.browser !== true,
						permissions: false,
						withdraw: false,
						choose: false,
						add: true,
						change: false,
						remove: false,
					}}
					intents={{
						requestPermission: () => done("permission"),
						withdrawPermission: () => done("withdrawal"),
						chooseProvider: () => done("choice"),
						enterKey: () => done("key"),
						addProvider: ({ pluginId }) => done(`add ${pluginId}`),
						changeProvider: () => done("change"),
						removeProvider: () => done("removal"),
						hideRemoved: () => void note("hide"),
					}}
				/>
			) : (
				<AiDraftingScreen
					thread={thread}
					providers={[{ ...provider, model: "dytest-1" }]}
					accounts={[{ account, providerId: INSTANCE, automatic: false }]}
					styleNotes=""
					intents={{
						requestDraft: () => note("draft"),
						openSuggestion: () => {},
						saveStyleNotes: () => note("notes"),
						requestAutomaticDrafting: () => note("automatic"),
						stopAutomaticDrafting: () => note("stop automatic"),
					}}
				/>
			)}
		</AppFrame>
	);
}

startAiModule(
	setup.missing === true ? () => Promise.reject(new Error("DYTEST module")) : loadComposition,
	{
		readState: instanceStateReader(platform, new URL("https://dytest-hub.invalid/")),
		approvals:
			setup.browser === true
				? null
				: {
						async adminOpen(kind, ids) {
							calls.push(`review ${kind} ${ids.join()}`);
							return "opened";
						},
					},
		openLink: setup.browser === true ? null : (link) => note(`link ${link}`),
		openAddProvider,
	},
);
Object.defineProperty(window, "planForTest", {
	value: {
		get calls() {
			return [...calls];
		},
		answer(next) {
			state = next;
		},
	} satisfies PlanScript,
});

const element = document.getElementById("root");
if (element === null) throw new Error("DYTEST missing application root");
createRoot(element).render(
	<StrictMode>
		<Page />
	</StrictMode>,
);
