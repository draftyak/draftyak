import {
	type ChannelContractOptions,
	channelChecks,
	checkChannelSelectedCatalogSync,
	checkChannelSelectedSync,
} from "@draftyak/plugin-testkit";
import { describe, expect, it } from "vitest";
import { chatFixture } from "./chat-fixture.ts";
import { examples } from "./examples.ts";
import { MAIL_ACCOUNT, mailFixture } from "./mail-fixture.ts";

const { "contract-mail": mail, "contract-chat": chat } = examples;
const selected = { checkChannelSelectedSync, checkChannelSelectedCatalogSync };

describe.each([
	{
		name: "mail",
		checks: channelChecks,
		// The kit's hub only runs an account's plugin that names the account itself.
		plugin: { ...mail, entry: { ...mail.entry, account: MAIL_ACCOUNT } },
		fixtures: mailFixture,
	},
	{ name: "chat", checks: { ...channelChecks, ...selected }, plugin: chat, fixtures: chatFixture },
])("the example $name channel on the kit's own hub", ({ checks, plugin, fixtures }) => {
	const options: ChannelContractOptions = { plugin, fixtures, mode: "in-memory" };
	it.each(Object.entries(checks))("passes %s", async (_name, check) => {
		expect(await check(options)).toEqual({ status: "pass" });
	});
});
