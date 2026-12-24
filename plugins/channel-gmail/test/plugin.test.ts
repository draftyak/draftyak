import { readFileSync } from "node:fs";
import { channelContract, createMockHub } from "@draftyak/plugin-testkit";
import type { AccountMode } from "@draftyak/protocol/entities/common";
import { validateManifest } from "@draftyak/protocol/manifest";
import { describe, expect, it } from "vitest";
import { createGmailPlugin } from "../src/index.ts";
import { GMAIL_PLUGIN_MANIFEST } from "../src/manifest.ts";
import { ACCOUNT, gmailContractFixture, gmailMailbox, gmailPlugin } from "./fixtures.ts";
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
