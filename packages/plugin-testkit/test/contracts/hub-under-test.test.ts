import { afterEach, describe, expect, it, vi } from "vitest";
import {
	aiProviderChecks,
	checkAiProviderProgress,
	checkAiProviderSurface,
} from "../../src/contracts/ai-provider.ts";
import {
	channelChecks,
	checkChannelBody,
	checkChannelDescribeProbe,
	checkChannelSend,
} from "../../src/contracts/channel.ts";
import type {
	ChannelHubUnderTest,
	HubUnderTest,
	MockHub,
	MockHubOptions,
} from "../../src/index.ts";
import * as factory from "../../src/mock-hub.ts";
import { aiFixture, fixtures as aiFixtures } from "../fixtures/ai-fixture/plugin.ts";
import { contractChannel, contractFixtures } from "../fixtures/channel-contract/plugin.ts";

afterEach(() => {
	vi.restoreAllMocks();
});

/** Nothing beyond what the interface names, as a hub outside the kit would be. */
function plain(hub: MockHub): HubUnderTest {
	return {
		manifest: hub.manifest,
		discover: () => hub.discover(),
		listTools: () => hub.listTools(),
		call: (name, args, meta) => hub.call(name, args, meta),
		close: () => hub.close(),
	};
}

function channelHub(
	input: MockHubOptions,
	facts: Partial<ChannelHubUnderTest["host"]> = {},
): ChannelHubUnderTest {
	const hub = factory.createMockHub(input);
	const { host } = hub;
	return {
		...plain(hub),
		host: {
			get auditComplete() {
				return facts.auditComplete ?? host.auditComplete;
			},
			get denials() {
				return facts.denials ?? host.denials.map(({ reason }) => ({ reason }));
			},
			get disabled() {
				return facts.disabled ?? host.disabled;
			},
			mintTicket: (rendered) => host.mintTicket(rendered),
			hasTicket: (id) => facts.hasTicket?.(id) ?? host.hasTicket(id),
			putBlob: (bytes) => host.putBlob(bytes),
		},
	};
}

/** The kit's in-memory hub answers without progress, so this one reports the scripted steps. */
function providerHub(input: MockHubOptions, steps = aiFixtures().progress): HubUnderTest {
	const hub = plain(factory.createMockHub(input));
	return {
		...hub,
		async call(name, args, meta, options) {
			const result = await hub.call(name, args, meta);
			for (const step of steps)
				options?.onProgress?.({
					jsonrpc: "2.0",
					method: "notifications/progress",
					params: { progressToken: meta?.progressToken as string, ...step },
				});
			return result;
		},
	};
}

const channel = {
	plugin: contractChannel(),
	mode: "in-memory",
	fixtures: contractFixtures,
} as const;
const provider = { plugin: aiFixture(), mode: "in-memory", fixtures: aiFixtures } as const;

describe("channel cases against another hub", () => {
	it.each(Object.entries(channelChecks))("asks %s of it alone", async (_name, check) => {
		const own = vi.spyOn(factory, "createMockHub");
		const createHub = vi.fn(channelHub);
		expect(await check({ ...channel, createHub: (input) => createHub(input) })).toEqual({
			status: "pass",
		});
		expect(createHub.mock.calls).toEqual([
			[{ mode: "in-memory", plugin: channel.plugin, upstreams: [expect.anything()] }],
		]);
		expect(own).toHaveBeenCalledTimes(1);
	});

	it.each([
		[{ auditComplete: false }, "CHANNEL_AUDIT_INCOMPLETE"],
		[{ denials: [{ reason: "OFF_RULE" }] }, "CHANNEL_EGRESS_DENIED"],
		[{ disabled: true }, "CHANNEL_DISABLED"],
	] as const)("counts what it reports: %o", async (facts, code) => {
		expect(
			await checkChannelBody({ ...channel, createHub: (input) => channelHub(input, facts) }),
		).toEqual({ status: "fail", code });
	});

	it("notices a send that leaves the ticket usable", async () => {
		expect(
			await checkChannelSend({
				...channel,
				createHub: (input) => channelHub(input, { hasTicket: () => true }),
			}),
		).toEqual({ status: "fail", code: "CHANNEL_SEND_TICKET_UNCONSUMED" });
	});

	it("closes it and the fixture, and reports one that can't start or close", async () => {
		let hub: ChannelHubUnderTest | undefined;
		const closed = vi.fn();
		const fixtures = () => contractFixtures(closed);
		const createHub = (input: MockHubOptions) => {
			hub = channelHub(input);
			return hub;
		};
		expect(await checkChannelDescribeProbe({ ...channel, fixtures, createHub })).toEqual({
			status: "pass",
		});
		await expect(hub?.discover()).rejects.toThrow("HOST_CLOSED");
		expect(
			await checkChannelDescribeProbe({
				...channel,
				fixtures,
				createHub: () => Promise.reject(new Error("DYTEST private detail")),
			}),
		).toEqual({ status: "fail", code: "CHANNEL_CHECK_FAILED" });
		expect(
			await checkChannelDescribeProbe({
				...channel,
				fixtures,
				createHub: (input) => ({
					...channelHub(input),
					close: () => Promise.reject(new Error("DYTEST private detail")),
				}),
			}),
		).toEqual({ status: "fail", code: "CHANNEL_CLOSE_FAILED" });
		expect(closed).toHaveBeenCalledTimes(3);
	});
});

describe("model provider cases against another hub", () => {
	it.each(Object.entries(aiProviderChecks))("asks %s of it alone", async (_name, check) => {
		const own = vi.spyOn(factory, "createMockHub");
		const createHub = vi.fn(providerHub);
		expect(await check({ ...provider, createHub: (input) => createHub(input) })).toEqual({
			status: "pass",
		});
		expect(createHub.mock.calls).toEqual([
			[{ mode: "in-memory", plugin: provider.plugin, upstreams: [] }],
		]);
		expect(own).toHaveBeenCalledTimes(1);
	});

	it("notices one that drops the plugin's progress", async () => {
		expect(
			await checkAiProviderProgress({ ...provider, createHub: (input) => providerHub(input, []) }),
		).toEqual({ status: "fail", code: "AI_PROGRESS_MISSING" });
	});

	it("reports one that can't start or close", async () => {
		expect(
			await checkAiProviderSurface({
				...provider,
				createHub: () => Promise.reject(new Error("DYTEST private detail")),
			}),
		).toEqual({ status: "fail", code: "AI_HUB_UNAVAILABLE" });
		expect(
			await checkAiProviderSurface({
				...provider,
				createHub: (input) => ({
					...providerHub(input),
					close: () => Promise.reject(new Error("DYTEST private detail")),
				}),
			}),
		).toEqual({ status: "fail", code: "AI_CLEANUP_FAILED" });
	});
});
