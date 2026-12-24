import {
	channelChecks,
	createMockHub,
	type MockHub,
	type MockPlugin,
} from "@draftyak/plugin-testkit";
import { MUTATIONS } from "@draftyak/protocol/channel-v1";
import { SEND_TICKET_META } from "@draftyak/protocol/send-ticket";
import { afterEach, describe, expect, it } from "vitest";
import {
	ACCOUNT,
	CONTENT_TYPE,
	gmailContractFixture,
	gmailMailbox,
	NOW,
	rendered,
	reply,
	THREAD,
} from "./fixtures.ts";

// The send, reconcile and egress checks send a message. The mutations check wants channel_mutate
// unlisted when no action is described, but both modes list the same tools.
const READ_CHECKS = [
	"surface",
	"tools",
	"describeProbe",
	"sync",
	"body",
	"unticketedSend",
	"listen",
	"errors",
];

/** Registers what a read-only account's plugin must do, in this process or in its own. */
export function readOnlyContract(plugin: MockPlugin, mode: "in-memory" | "process"): void {
	describe("read-only account", () => {
		const hubs: MockHub[] = [];
		afterEach(async () => {
			await Promise.all(hubs.splice(0).map((hub) => hub.close()));
		});
		// The host itself would allow a full account, so every refusal here is the plugin's own.
		function open() {
			const { backend, upstream } = gmailMailbox("read_only");
			const account = { id: ACCOUNT, mode: "full" as const };
			const hub = createMockHub({ mode, plugin, upstreams: [upstream], account });
			hubs.push(hub);
			return { backend, hub, requests: () => upstream.recorder.takeRequests().length };
		}

		it.each(READ_CHECKS)("passes the channel contract's %s check", async (name) => {
			const fixtures = () => gmailContractFixture("read_only");
			expect(await channelChecks[name]?.({ plugin, mode, fixtures })).toEqual({ status: "pass" });
		});

		it("describes no organize action and refuses every one", async () => {
			const { hub, requests } = open();
			expect((await hub.call("channel_describe", {})).structuredContent).toEqual({
				channel: "email",
				mutations: [],
				attachments: false,
				listen: false,
			});
			for (const op of MUTATIONS) {
				const result = await hub.call("channel_mutate", {
					op,
					messages: [{ kind: "email", providerId: "question" }],
					...(op === "label" || op === "unlabel" ? { labelIds: ["Label_1"] } : {}),
				});
				expect(result).toMatchObject({ isError: true, structuredContent: { code: "UNSUPPORTED" } });
			}
			expect(requests()).toBe(0);
			expect(hub.host.denials).toEqual([]);
		});

		it("refuses even a ticketed send and leaves the ticket unspent", async () => {
			const { hub, requests } = open();
			const mintedAt = Date.now();
			const ticket = hub.host.mintTicket({ ...rendered, mintedAt, deliverBy: mintedAt + 120_000 });
			const result = await hub.call(
				"channel_send",
				{
					method: rendered.method,
					url: rendered.url,
					contentType: CONTENT_TYPE,
					body: hub.host.putBlob(rendered.body),
				},
				{ [SEND_TICKET_META]: ticket },
			);
			expect(result).toMatchObject({ isError: true, structuredContent: { code: "UNSUPPORTED" } });
			expect(requests()).toBe(0);
			expect(hub.host.hasTicket(ticket.id)).toBe(true);
			expect(hub.host.denials).toEqual([]);
		});

		it("still lists the account's sent mail", async () => {
			const { backend, hub } = open();
			const sent = { threadId: THREAD, raw: reply, labelIds: ["SENT"], internalDate: NOW };
			backend.addMessage({ id: "sent", ...sent });
			const result = await hub.call("channel_send_reconcile", {
				attemptAt: NOW,
				target: { kind: "email", threadId: THREAD },
			});
			expect(result.structuredContent).toMatchObject({
				candidates: [{ providerId: "sent", threadId: THREAD }],
				complete: true,
			});
		});
	});
}
