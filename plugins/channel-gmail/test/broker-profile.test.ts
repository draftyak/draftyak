import { createMockHub } from "@draftyak/plugin-testkit";
import type { AccountMode } from "@draftyak/protocol/entities/common";
import type { ChannelProfile } from "@draftyak/protocol/manifest";
import { SEND_TICKET_META } from "@draftyak/protocol/send-ticket";
import { beforeAll, describe, expect, it } from "vitest";
import {
	type ChannelRequest,
	decideChannelRequest,
} from "../../../apps/hub/src/plugins/broker/channel/decision.ts";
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

/** Every kind of request the plugin makes for a full account, as it reached the provider. */
async function requests(): Promise<ChannelRequest[]> {
	const { backend, upstream } = gmailMailbox("full");
	const hub = createMockHub({
		mode: "in-memory",
		plugin: gmailPlugin("full"),
		upstreams: [upstream],
		account: { id: ACCOUNT, mode: "full" },
	});
	try {
		const message = { kind: "email", providerId: "question" };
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
		await call("channel_mutate", { op: "archive", messages: [message] });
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
		return upstream.recorder.takeRequests().map(({ method, host, target, headers }) => ({
			method,
			url: `https://${host}${target}`,
			headers: Object.entries(headers),
		}));
	} finally {
		await hub.close();
	}
}

it("declares the same Gmail profile for full and read-only accounts", () => {
	expect(GMAIL_PLUGIN_MANIFEST.egress).toEqual({ profile: "gmail-v1" });
});

describe("the hub's broker rules for Gmail", () => {
	let made: ChannelRequest[];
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
		for (const { method, url, headers } of made) {
			const decision = decide("gmail-v1", "full", { method, url, headers });
			if (!decision.allowed) throw new Error(`${decision.code}: ${method} ${url}`);
			if (decision.class !== "read") others.push(decision.class);
			// A ticketed send carries the rendered headers instead of the plugin's.
			expect(decision).toMatchObject({ method, url, headers: decision.ticketed ? [] : headers });
		}
		expect(others).toEqual(["organize", "send"]);
		expect(made.map(path)).toContain(`/gmail/v1/users/me/threads/${THREAD}`);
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
			expect(refused).toEqual([
				["POST", "/gmail/v1/users/me/messages/question/modify", organize],
				["POST", "/upload/gmail/v1/users/me/messages/send", send],
			]);
		},
	);
});
