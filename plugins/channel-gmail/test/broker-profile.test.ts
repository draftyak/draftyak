import { planGmailMutation } from "@draftyak/gmail-mutations";
import { createMockHub } from "@draftyak/plugin-testkit";
import type { AccountMode } from "@draftyak/protocol/entities/common";
import { parseStrict } from "@draftyak/protocol/jcs";
import type { ChannelProfile } from "@draftyak/protocol/manifest";
import { SEND_TICKET_META } from "@draftyak/protocol/send-ticket";
import { beforeAll, describe, expect, it } from "vitest";
import {
	type ChannelRequest,
	decideChannelRequest,
} from "../../../apps/hub/src/plugins/broker/channel/decision.ts";
import { isGmailLabelChange } from "../../../apps/hub/src/plugins/broker/channel/label-change.ts";
import { GMAIL_PLUGIN_MANIFEST } from "../src/manifest.ts";
import {
	ACCOUNT,
	CONTENT_TYPE,
	gmailMailbox,
	gmailPlugin,
	NOW,
	REPLY_ID,
	rendered,
	THREAD,
} from "./fixtures.ts";

const message = { kind: "email", providerId: "question" };
const changes = (labelIds: readonly string[]) => [
	...["archive", "unarchive", "read", "unread"].map((op) => ({ op, messages: [message] })),
	...["label", "unlabel"].map((op) => ({ op, messages: [message], labelIds })),
];

/** Every kind of request the plugin makes for a full account, as it reached the provider. */
async function requests(): Promise<(ChannelRequest & { readonly body: Uint8Array })[]> {
	const { backend, upstream } = gmailMailbox("full");
	const hub = createMockHub({
		mode: "in-memory",
		plugin: gmailPlugin("full"),
		upstreams: [upstream],
		account: { id: ACCOUNT, mode: "full" },
	});
	try {
		const call = async (name: string, args: Record<string, unknown>, meta = {}) => {
			const result = await hub.call(name, args, meta);
			if (result.isError) throw new Error(`${name} failed`);
			return result.structuredContent as Record<string, unknown>;
		};
		await call("channel_probe", {});
		const { cursor } = await call("channel_sync", { mode: "initial", since: 0 });
		backend.setLabels("question", ["INBOX"]);
		await call("channel_sync", { mode: "delta", cursor });
		await call("channel_body_fetch", { message });
		for (const change of changes(["Label_1", "Label_2"])) await call("channel_mutate", change);
		const mintedAt = Date.now();
		const ticket = hub.host.mintTicket({ ...rendered, mintedAt, deliverBy: mintedAt + 120_000 });
		await call(
			"channel_send",
			{
				method: rendered.method,
				url: rendered.url,
				contentType: CONTENT_TYPE,
				body: hub.host.putBlob(rendered.body),
			},
			{ [SEND_TICKET_META]: ticket },
		);
		const targets = [
			{ rfc822MessageId: REPLY_ID },
			{ threadId: THREAD },
			{ threadId: "thread-older" },
		];
		for (const target of targets)
			await call("channel_send_reconcile", {
				attemptAt: NOW,
				target: { kind: "email", ...target },
			});
		return upstream.recorder.takeRequests().map(({ method, host, target, headers, body }) => ({
			method,
			url: `https://${host}${target}`,
			headers: Object.entries(headers),
			body,
		}));
	} finally {
		await hub.close();
	}
}

it("declares the same Gmail profile for full and read-only accounts", () => {
	expect(GMAIL_PLUGIN_MANIFEST.egress).toEqual({ profile: "gmail-v1" });
});

describe("the hub's broker rules for Gmail", () => {
	let made: Awaited<ReturnType<typeof requests>>;
	beforeAll(async () => {
		made = await requests();
	});
	const path = ({ url }: ChannelRequest) => new URL(url).pathname;
	const decide = (profile: ChannelProfile, accountMode: AccountMode, request: ChannelRequest) =>
		decideChannelRequest({ profile, accountMode }, request, {
			state: path(request).endsWith("/messages/send") ? "redeemed" : "absent",
		});

	it("let through everything the plugin requests for a full account, unchanged", () => {
		const others: string[] = [];
		for (const { method, url, headers, body } of made) {
			const decision = decide("gmail-v1", "full", { method, url, headers });
			if (!decision.allowed) throw new Error(`${decision.code}: ${method} ${url}`);
			if (decision.class !== "read") others.push(decision.class);
			if (decision.class === "organize")
				expect(isGmailLabelChange(decision.url, parseStrict(body))).toBe(true);
			// A ticketed send carries the rendered headers instead of the plugin's.
			expect(decision).toMatchObject({ method, url, headers: decision.ticketed ? [] : headers });
		}
		expect(others).toEqual([...changes([]).map(() => "organize"), "send"]);
		expect(made.map(path)).toContain(`/gmail/v1/users/me/threads/${THREAD}`);
	});

	it("let through exactly the label changes that the plugin plans", () => {
		const own = Array.from({ length: 21 }, (_, index) => `Label_${index}`);
		const lists = [
			...[[], ["INBOX"], ["UNREAD"], ["TRASH"], ["SPAM"], ["STARRED"], ["INBOX", "UNREAD"]],
			...[["Label_1"], ["Label_1", "Label_1"], ["Label_1", "INBOX"], ["Label_"], ["Label_a.b"]],
			...[122, 123].map((length) => [`Label_${"a".repeat(length)}`]),
			...[own.slice(1), own],
		];
		const plans = (labelIds: string[]) =>
			changes(labelIds).flatMap((change) => {
				try {
					return planGmailMutation(change).requests.map(({ body }) => body);
				} catch {
					return [];
				}
			});
		const planned = new Set(lists.flatMap(plans));
		expect(planned.size).toBe(10);
		const { url } = planGmailMutation({ op: "archive", messages: [message] }).requests[0] ?? {};
		for (const addLabelIds of lists)
			for (const removeLabelIds of lists) {
				const body = JSON.stringify({ addLabelIds, removeLabelIds });
				expect(isGmailLabelChange(url ?? "", parseStrict(body)), body).toBe(planned.has(body));
			}
	});

	it.each([
		["gmail-v1", "account_read_only", "account_read_only"],
		["gmail-readonly-v1", "off_profile", "ticket_off_profile"],
	] as const)(
		"leave a read-only account the plugin's reads under %s",
		(profile, organize, send) => {
			const refused = made.flatMap((request) => {
				const decision = decide(profile, "read_only", request);
				return decision.allowed ? [] : [[request.method, path(request), decision.code]];
			});
			const modify = ["POST", "/gmail/v1/users/me/messages/question/modify", organize];
			expect(refused).toEqual([
				...changes([]).map(() => modify),
				["POST", "/upload/gmail/v1/users/me/messages/send", send],
			]);
		},
	);
});
