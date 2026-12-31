import type { MockHubOptions } from "@draftyak/plugin-testkit";
import * as testkit from "@draftyak/plugin-testkit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCompatibleContractFixture } from "../../../../../packages/plugin-testkit/test/fixtures/ai-provider-compatible-http/fixture.ts";
import { createMessagesContractFixture } from "../../../../../packages/plugin-testkit/test/fixtures/ai-provider-messages-http/fixture.ts";
import { createResponsesContractFixture } from "../../../../../packages/plugin-testkit/test/fixtures/ai-provider-responses-http/fixture.ts";
import { requireLoopbackNetworkGuard } from "../../helpers/loopback-network.ts";
import { chatFixture } from "./chat-fixture.ts";
import { type ExampleName, examples } from "./examples.ts";
import { type ContractHub, openContractHub } from "./hub.ts";
import { mailFixture } from "./mail-fixture.ts";

type Result = { readonly status: "pass" } | { readonly status: "fail"; readonly code: string };
type Case = (options: {
	plugin: MockHubOptions["plugin"];
	fixtures: never;
	createHub: ContractHub["createHub"];
}) => Promise<Result>;

interface Example {
	readonly kind: "Channel" | "AiProvider";
	readonly fixtures: () => unknown;
	readonly processes: number;
	/** What the hub asks the provider for by itself. */
	readonly hubRequests?: readonly string[];
	/** Cases that this hub can't be asked, with the reason and how such a case fails today. */
	readonly notAsked?: Readonly<Record<string, { readonly code: string; readonly why: string }>>;
}

const sentMail = "GET /gmail/v1/users/me/messages/m-approved?format=metadata";
const noModelList = {
	checkAiProviderModels: {
		code: "AI_MODELS_INVALID",
		why: "the broker has no rule for the model list of a compatible server, so it refuses it",
	},
};
const EXAMPLES: Readonly<Record<ExampleName, Example>> = {
	"contract-mail": {
		kind: "Channel",
		fixtures: mailFixture,
		// A used ticket has the hub disable the plugin, so the case after that one starts anew.
		processes: 2,
		// It looks at each mail that it has sent.
		hubRequests: [sentMail, sentMail, sentMail],
		notAsked: {
			checkChannelSelectedSync: {
				code: "CHANNEL_SELECTED_FIXTURE",
				why: "selected work names a Slack conversation, so a mail channel has none",
			},
			checkChannelSelectedCatalogSync: {
				code: "CHANNEL_CATALOG_FIXTURE",
				why: "the catalog is the list of Slack conversations, so a mail channel has none",
			},
		},
	},
	"contract-chat": {
		kind: "Channel",
		fixtures: chatFixture,
		processes: 2,
		notAsked: {
			checkChannelListen: {
				code: "CHANNEL_RESULT",
				why: "the supervisor names no listener for a lease yet, so no channel can hold one",
			},
		},
	},
	"contract-responses": {
		kind: "AiProvider",
		fixtures: () => createResponsesContractFixture().fixtures(),
		processes: 1,
	},
	"contract-messages": {
		kind: "AiProvider",
		fixtures: () => createMessagesContractFixture().fixtures(),
		processes: 1,
	},
	"contract-json-schema": {
		kind: "AiProvider",
		fixtures: () => createCompatibleContractFixture("json_schema").fixtures(),
		processes: 1,
		notAsked: noModelList,
	},
	"contract-json-object": {
		kind: "AiProvider",
		fixtures: () => createCompatibleContractFixture("json_object").fixtures(),
		processes: 1,
		notAsked: noModelList,
	},
	"contract-ollama": {
		kind: "AiProvider",
		fixtures: () => createCompatibleContractFixture("ollama").fixtures(),
		processes: 1,
		notAsked: noModelList,
	},
};

/** Every case that the kit has, so a new one is asked here as well. */
const cases = Object.entries(testkit).filter(([name]) => name.startsWith("check")) as [
	string,
	Case,
][];
const casesOf = ({ kind }: Example) => cases.filter(([name]) => name.startsWith(`check${kind}`));

let hub: ContractHub;
const cleanups: (() => unknown)[] = [];
beforeAll(async () => {
	requireLoopbackNetworkGuard().assertActive();
	hub = await openContractHub(cleanups);
});
afterAll(async () => {
	for (const cleanup of cleanups.reverse()) await cleanup();
});

it("asks this hub every case of the kit, or says why not", () => {
	const kinds = [...new Set(Object.values(EXAMPLES).map(({ kind }) => `check${kind}`))];
	expect(cases.filter(([name]) => !kinds.some((kind) => name.startsWith(kind)))).toEqual([]);
	for (const example of Object.values(EXAMPLES))
		expect(casesOf(example).map(([name]) => name)).toEqual(
			expect.arrayContaining(Object.keys(example.notAsked ?? {})),
		);
});

describe.each(Object.entries(EXAMPLES))(
	"%s on the hub's supervisor and broker",
	(name, example) => {
		const plugin = examples[name as ExampleName];
		it.each(casesOf(example))("%s", async (title, check) => {
			const result = await check({
				plugin,
				fixtures: example.fixtures as never,
				createHub: hub.createHub,
			});
			const refused = example.notAsked?.[title];
			// A case that isn't asked is run too: once it stops failing like this, its reason is gone.
			expect(result).toEqual(refused ? { status: "fail", code: refused.code } : { status: "pass" });
		});

		it("needs no more processes and makes no other requests than expected", () => {
			expect(hub.started(name)).toBe(example.processes);
			expect(hub.requestsOfItsOwn(name)).toEqual(example.hubRequests ?? []);
		});
	},
);
