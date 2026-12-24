import { createMockHub } from "@draftyak/plugin-testkit";
import { SEND_TICKET_META } from "@draftyak/protocol/send-ticket";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { canonicalChannelUrl } from "../../../apps/hub/src/plugins/broker/channel/canonical.ts";
import {
	type ChannelMethod,
	classifyChannelRequest,
	PROFILE_CLASSES,
} from "../../../apps/hub/src/plugins/broker/channel/profiles.ts";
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

interface Sent {
	readonly method: string;
	readonly url: string;
}

/** Every kind of request the plugin makes for a full account, as it reached the provider. */
async function requests(): Promise<Sent[]> {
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
		for (const target of [{ rfc822MessageId: REPLY_ID }, { threadId: THREAD }])
			await call("channel_send_reconcile", {
				attemptAt: NOW,
				target: { kind: "email", ...target },
			});
		return upstream.recorder
			.takeRequests()
			.map(({ method, host, target }) => ({ method, url: `https://${host}${target}` }));
	} finally {
		await hub.close();
	}
}

describe("the hub's Gmail request profiles", () => {
	let made: Sent[];
	beforeAll(async () => {
		made = await requests();
	});
	afterAll(() => {
		made = [];
	});
	const classify = (profile: "gmail-v1" | "gmail-readonly-v1", { method, url }: Sent) => {
		const canonical = canonicalChannelUrl(url);
		if (canonical === undefined) throw new Error(`Not canonical: ${url}`);
		const found = classifyChannelRequest(profile, method as ChannelMethod, canonical);
		return "class" in found && PROFILE_CLASSES[profile].includes(found.class)
			? found.class
			: "refused";
	};

	it("permit everything the plugin requests for a full account", () => {
		const classes = made.map((request) => classify("gmail-v1", request));
		expect(classes).not.toContain("refused");
		expect(classes.filter((found) => found !== "read")).toEqual(["organize", "send"]);
	});

	it("leave a read-only account the plugin's reads", () => {
		const refused = made.filter((request) => classify("gmail-readonly-v1", request) === "refused");
		expect(refused.map(({ method, url }) => [method, new URL(url).pathname])).toEqual([
			["POST", "/gmail/v1/users/me/messages/question/modify"],
			["POST", "/upload/gmail/v1/users/me/messages/send"],
		]);
	});
});
