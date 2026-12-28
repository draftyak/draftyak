import { readFileSync } from "node:fs";
import { createFake, GMAIL_HOST } from "@draftyak/fakes";
import { channelContract, createMockHub } from "@draftyak/plugin-testkit";
import type { AccountMode } from "@draftyak/protocol/entities/common";
import { validateManifest } from "@draftyak/protocol/manifest";
import { describe, expect, it, onTestFinished } from "vitest";
import { createGmailPlugin } from "../src/index.ts";
import { GMAIL_PLUGIN_MANIFEST } from "../src/manifest.ts";
import {
	ACCOUNT,
	gmailContractFixture,
	gmailMailbox,
	gmailPlugin,
	NOW,
	reply,
	THREAD,
} from "./fixtures.ts";
import { readOnlyContract } from "./read-only.ts";

const file = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url));

await channelContract({
	mode: "in-memory",
	plugin: gmailPlugin("full"),
	fixtures: () => gmailContractFixture("full"),
});
readOnlyContract(gmailPlugin("read_only"), "in-memory");

describe("Gmail plugin declaration", () => {
	it("is valid, frozen and the one the package ships", () => {
		expect(validateManifest(file("draftyak.plugin.json"))).toEqual({
			ok: true,
			manifest: GMAIL_PLUGIN_MANIFEST,
		});
		const { version } = JSON.parse(file("package.json").toString("utf8"));
		expect(GMAIL_PLUGIN_MANIFEST.version).toBe(version);
		const open: unknown[] = [];
		(function visit(value: unknown): void {
			if (value === null || typeof value !== "object") return;
			if (!Object.isFrozen(value)) open.push(value);
			for (const child of Object.values(value)) visit(child);
		})(GMAIL_PLUGIN_MANIFEST);
		expect(open).toEqual([]);
	});

	it("asks each mode for its own Gmail scope only", () => {
		const full = ["openid", "email", "https://www.googleapis.com/auth/gmail.modify"];
		const readOnly = ["openid", "email", "https://www.googleapis.com/auth/gmail.readonly"];
		expect(GMAIL_PLUGIN_MANIFEST.auth).toEqual({
			kind: "oauth2-pkce-loopback",
			endpoints: {
				authorization: "https://accounts.google.com/o/oauth2/v2/auth",
				token: "https://oauth2.googleapis.com/token",
				revocation: "https://oauth2.googleapis.com/revoke",
			},
			scopes: full,
			requiredGrantedScopes: full,
			modes: { read_only: { scopes: readOnly, requiredGrantedScopes: readOnly } },
		});
	});
});

describe("Gmail plugin entry", () => {
	it.each([undefined, null, "", "readonly", "FULL", ["full"]])(
		"serves no account in the mode %j",
		(mode) => {
			expect(() => createGmailPlugin(mode as never)).toThrow(TypeError);
		},
	);

	it("lists the same tools in both modes", async () => {
		const surface = async (mode: AccountMode) => {
			const { upstream } = gmailMailbox(mode);
			const hub = createMockHub({
				mode: "in-memory",
				plugin: gmailPlugin(mode),
				upstreams: [upstream],
				account: { id: ACCOUNT, mode },
			});
			try {
				return [(await hub.discover()).capabilities, (await hub.listTools()).tools];
			} finally {
				await hub.close();
			}
		};
		expect(await surface("read_only")).toEqual(await surface("full"));
	});
});

describe("Gmail plugin against a mailbox", () => {
	const initial = { mode: "initial", since: NOW - 30 * 86_400_000 };

	async function open() {
		const { backend, upstream } = gmailMailbox("full");
		const hub = createMockHub({
			mode: "in-memory",
			plugin: gmailPlugin("full"),
			upstreams: [upstream],
			account: { id: ACCOUNT, mode: "full" },
		});
		onTestFinished(() => hub.close());
		backend.setLabels("question", ["INBOX"]);
		const call = async (name: string, args: Record<string, unknown>) =>
			(await hub.call(name, args)).structuredContent as Record<string, unknown>;
		const { cursor } = await call("channel_sync", initial);
		return { backend, call, delta: () => call("channel_sync", { mode: "delta", cursor }) };
	}

	it("archives, syncs and opens a message that has no label left", async () => {
		const { call, delta } = await open();
		const message = { kind: "email", providerId: "question" };
		expect(await call("channel_mutate", { op: "archive", messages: [message] })).toEqual({});
		const unlabelled = { providerId: "question", threadId: THREAD, labelIds: [] };
		expect((await delta()).changes).toEqual([{ kind: "email.labels", ...unlabelled }]);
		expect((await call("channel_sync", initial)).changes).toMatchObject([
			{ kind: "email.message", ...unlabelled },
		]);
		expect(await call("channel_body_fetch", { message })).toMatchObject({ message: unlabelled });
	});

	it("lists and opens a message with thousands of header lines", async () => {
		const headers = Array.from({ length: 7_000 }, (_, at) => ({
			name: "X-DYTEST",
			value: `${at}`,
		}));
		const upstream = createFake(
			{
				async fetch(request) {
					const { pathname, searchParams } = new URL(request.url);
					const id = pathname.split("/").at(-1) ?? "";
					if (id === "profile")
						return Response.json({
							emailAddress: "dytest@draftyak.example",
							messagesTotal: 4,
							threadsTotal: 1,
							historyId: "1000",
						});
					if (id === "messages")
						return Response.json({
							messages: ["m0", "m1", "m2", "m3"].map((id) => ({ id, threadId: THREAD })),
						});
					const format = searchParams.get("format");
					if (format === "raw")
						return Response.json({ id, raw: Buffer.from(reply).toString("base64url") });
					return Response.json({
						id,
						threadId: THREAD,
						labelIds: ["INBOX"],
						internalDate: String(NOW),
						...(id === "m2" && format !== "minimal" ? { payload: { headers } } : {}),
					});
				},
			},
			{ host: GMAIL_HOST },
		);
		const hub = createMockHub({
			mode: "in-memory",
			plugin: gmailPlugin("full"),
			upstreams: [upstream],
			account: { id: ACCOUNT, mode: "full" },
		});
		onTestFinished(() => hub.close());
		const listed = await hub.call("channel_sync", initial);
		expect(listed.structuredContent).toMatchObject({ changes: { length: 4 }, more: false });
		const message = { kind: "email", providerId: "m2" };
		const opened = await hub.call("channel_body_fetch", { message });
		expect(opened.structuredContent).toMatchObject({ message: { providerId: "m2" } });
	});

	it("tells the hub how long Gmail asks change polling to wait", async () => {
		const { backend, delta } = await open();
		backend.faults.add({ kind: "rate-limit", retryAfter: 7_200 });
		expect(await delta()).toEqual({ code: "RATE_LIMITED", retryAfterMs: 7_200_000 });
	});

	it("says why a change of labels stopped and how many messages were changed", async () => {
		const { backend, call } = await open();
		const archive = (...ids: string[]) =>
			call("channel_mutate", {
				op: "archive",
				messages: ids.map((providerId) => ({ kind: "email", providerId })),
			});
		const path = /\/older\/modify$/;
		backend.faults.add({ kind: "rate-limit", retryAfter: 60, path });
		expect(await archive("question", "older")).toEqual({
			code: "RATE_LIMITED",
			retryAfterMs: 60_000,
			detail: "confirmed 1",
		});
		expect(backend.message("question").labelIds).toEqual([]);
		expect(backend.message("older").labelIds).toEqual(["INBOX"]);
		expect(await archive("older")).toEqual({});
		expect(await archive("missing", "older")).toEqual({ code: "NOT_FOUND" });
	});
});

describe("Gmail plugin answers and the SDK frame", () => {
	it.each([
		[15, true],
		[16, false],
	])(
		"finds the oldest of %i sent messages with as many labels as allowed",
		async (count, complete) => {
			const labels = Array.from({ length: 255 }, (_, at) => `Label_${at}_`.padEnd(256, "x"));
			const ids = Array.from({ length: count }, (_, at) => `m${at}`);
			const upstream = createFake(
				{
					async fetch(request) {
						const { pathname, searchParams } = new URL(request.url);
						if (searchParams.has("q"))
							return Response.json({
								messages: ids.toReversed().map((id) => ({ id, threadId: THREAD })),
							});
						const id = pathname.split("/").at(-1) ?? "";
						if (searchParams.get("format") === "raw")
							return Response.json({ id, raw: Buffer.from(reply).toString("base64url") });
						return Response.json({
							id,
							threadId: THREAD,
							labelIds: ["SENT", ...labels],
							internalDate: String(NOW + Number(id.slice(1))),
						});
					},
				},
				{ host: GMAIL_HOST },
			);
			const hub = createMockHub({
				mode: "in-memory",
				plugin: gmailPlugin("full"),
				upstreams: [upstream],
				account: { id: ACCOUNT, mode: "full" },
			});
			onTestFinished(() => hub.close());
			const result = await hub.call("channel_send_reconcile", {
				attemptAt: NOW,
				target: { kind: "email", threadId: THREAD },
			});
			expect(result.structuredContent).toMatchObject({
				candidates: ids.slice(0, 15).map((providerId) => ({ providerId })),
				complete,
			});
		},
	);
});
