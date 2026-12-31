import { matchRequest } from "@draftyak/plugin-testkit/policy";
import type { ChannelProfile, PluginManifestV1 } from "@draftyak/protocol/manifest";
import { expect, it } from "vitest";
import {
	type ChannelMethod,
	decideChannelRequest,
} from "../../../src/plugins/broker/channel/index.ts";

const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const SLACK = "https://slack.com/api";
const METHODS: readonly ChannelMethod[] = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];
const URLS = [
	`${GMAIL}/profile`,
	`${GMAIL}/profile?fields=emailAddress`,
	`${GMAIL}/messages`,
	`${GMAIL}/messages?q=in:sent&maxResults=5`,
	`${GMAIL}/messages?access_token=DYTEST`,
	`${GMAIL}/messages?KEY=DYTEST`,
	`${GMAIL}/messages?oauth_token=DYTEST`,
	`${GMAIL}/messages?token=DYTEST`,
	`${GMAIL}/messages?$.xgafv=1`,
	`${GMAIL}/messages/m1?format=raw`,
	`${GMAIL}/messages/a%20b`,
	`${GMAIL}/messages/a%2520b`,
	`${GMAIL}/messages/a%2Fb`,
	`${GMAIL}/messages/m1/attachments/a1`,
	`${GMAIL}/messages/m1/modify`,
	`${GMAIL}/messages/batchModify`,
	`${GMAIL}/messages/batchDelete`,
	`${GMAIL}/messages/m1/trash`,
	`${GMAIL}/messages/send`,
	`${GMAIL}/messages/SEND`,
	`${GMAIL}/drafts`,
	`${GMAIL}/drafts/send`,
	`${GMAIL}/threads`,
	`${GMAIL}/threads/t1`,
	`${GMAIL}/threads/t1/modify`,
	`${GMAIL}/history?startHistoryId=1`,
	`${GMAIL}/labels`,
	`${GMAIL}/labels/L1`,
	`${GMAIL}/settings/filters`,
	"https://gmail.googleapis.com/gmail/v1/users/other/profile",
	"https://gmail.googleapis.com/gmail/v1/users/other/messages",
	"https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=multipart",
	"https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/Send?uploadType=multipart",
	"https://gmail.googleapis.com/upload/gmail/v1/users/me/drafts/send",
	"https://gmail.googleapis.com/resumable/upload/gmail/v1/users/me/messages/send",
	"https://gmail.googleapis.com/batch/gmail/v1",
	"https://gmail.googleapis.com:8443/gmail/v1/users/me/labels",
	"https://www.googleapis.com/gmail/v1/users/me/labels",
	"https://people.googleapis.com/gmail/v1/users/me/labels",
	...[
		"conversations.history",
		"conversations.replies",
		"conversations.info",
		"conversations.members",
		"conversations.list",
		"users.conversations",
		"users.info",
		"users.list",
		"auth.test",
		"auth.revoke",
		"apps.connections.open",
		"chat.postMessage",
		"chat.PostMessage",
		"chat.scheduleMessage",
		"chat.delete",
		"files.upload",
	].map((name) => `${SLACK}/${name}`),
	`${SLACK}/conversations.history?channel=C1&cursor=token`,
	`${SLACK}/conversations.history?Token=DYTEST`,
	`${SLACK}/conversations.history?access_token=DYTEST`,
	`${SLACK}/conversations.history?$filter=1`,
	`${SLACK}/conversations.history/extra`,
	"https://files.slack.com/api/users.info",
];

it.each<ChannelProfile>(["gmail-v1", "gmail-readonly-v1", "slack-v1"])(
	"has the kit let the same %s requests through as this hub",
	(profile) => {
		const manifest = { kind: "channel", egress: { profile } } as PluginManifestV1;
		const rows = URLS.flatMap((url) => METHODS.map((method) => ({ method, url })));
		const kit = rows.map(({ method, url }) => ({
			method,
			url,
			found: matchRequest(manifest, url, method, new Map())?.rule.class,
		}));
		const hub = rows.map(({ method, url }) => ({
			method,
			url,
			found: decideChannelRequest(
				{ profile, accountMode: "full" },
				{ method, url, headers: [] },
				{ state: "absent" },
			),
		}));
		// A send has no ticket here, so neither lets one through.
		expect(
			kit.map((row) => ({ ...row, found: row.found === "send" ? undefined : row.found })),
		).toEqual(
			hub.map((row) => ({ ...row, found: row.found.allowed ? row.found.class : undefined })),
		);
		expect(hub.some(({ found }) => found.allowed)).toBe(true);
		for (const [index, { found }] of kit.entries())
			if (found === "send") expect(hub[index]?.found).toMatchObject({ code: "ticket_missing" });
	},
);
