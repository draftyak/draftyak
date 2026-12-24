import { canonicalize } from "@draftyak/protocol/jcs";
import type { SlackConnectIdentity } from "../../identity/slack-connect-identity.ts";
import { SLACK_RETENTION_MS } from "./retention-data.ts";
import { data, hasControls, invalid, text } from "./validation.ts";

// The hub decides what the Slack app may ask for; the plugin's manifest has to match it.
const USER_SCOPES: readonly string[] = Object.freeze([
	"channels:history",
	"channels:read",
	"groups:history",
	"groups:read",
	"im:history",
	"im:read",
	"mpim:history",
	"mpim:read",
	"users:read",
	"chat:write",
]);
const USER_EVENTS = ["message.channels", "message.groups", "message.im", "message.mpim"];

export interface SlackInstallDisclosure {
	readonly version: number;
	readonly text: readonly string[];
}

/** A changed text needs a new version, so that the owner reads it again. */
export const SLACK_INSTALL_DISCLOSURE: SlackInstallDisclosure = Object.freeze({
	version: 1,
	text: Object.freeze([
		"DraftYak reads the messages, threads, conversation details and member profiles in every Slack conversation you are in, including private channels and direct messages.",
		`It keeps this data encrypted in your DraftYak hub. Messages and member profiles are deleted after ${SLACK_RETENTION_MS / 86_400_000} days without activity, conversation details when you disconnect the account.`,
		"It posts as you only after you approve the exact message with your PIN.",
		"It sends Slack data to an AI provider outside your own computer only after you opted in to that provider by name and confirmed that training on your data is turned off there.",
		"When you disconnect the account, or DraftYak finds that the app was removed, it cancels waiting messages and deletes the stored Slack data within 14 business days.",
		"The Slack app belongs to you. Its tokens stay encrypted in the hub and are never shown in the web app.",
		"Your workspace's rules apply. An admin may have to allow the app before you can install it.",
	]),
});

export type SlackTokenCheck =
	| { readonly ok: true; readonly identity: SlackConnectIdentity }
	| { readonly ok: false; readonly error: string };

export interface SlackInstallFacts {
	/** The Slack app manifest from the installed plugin's package. */
	readonly manifest: unknown;
	/** The aliases of all accounts in the hub. */
	readonly aliases: readonly string[];
	/** The disclosure version the owner has read. */
	readonly disclosureVersion: number | null;
	/** Slack's answer about the entered token; null before a token was entered. */
	readonly token: SlackTokenCheck | null;
}

interface SlackAppSetup {
	readonly disclosure: SlackInstallDisclosure;
	readonly link: string;
	readonly scopes: readonly string[];
	readonly alias: string;
}

export type SlackInstallStep =
	| { readonly step: "disclosure"; readonly disclosure: SlackInstallDisclosure }
	| (SlackAppSetup &
			(
				| { readonly step: "create_app" | "check_failed" }
				| {
						readonly step: "replace_token";
						readonly reason: "revoked" | "expired" | "no_workspace";
				  }
				| {
						readonly step: "fix_scopes";
						readonly missing: readonly string[];
						readonly extra: boolean;
				  }
				| { readonly step: "confirm"; readonly workspace: string; readonly user: string }
			));

function label(value: unknown, maxUnits: number): string {
	const checked = text(value, maxUnits);
	if (checked === "" || hasControls(checked)) invalid();
	return checked;
}

function createAppLink(manifest: unknown): string {
	const shown = data(data(manifest).display_information);
	const allowed = {
		_metadata: { major_version: 1 },
		display_information: {
			name: label(shown.name, 35),
			description: label(shown.description, 140),
		},
		oauth_config: { scopes: { user: USER_SCOPES } },
		settings: {
			event_subscriptions: { user_events: USER_EVENTS },
			org_deploy_enabled: false,
			socket_mode_enabled: true,
			token_rotation_enabled: false,
			is_mcp_enabled: false,
		},
	};
	try {
		if (canonicalize(manifest) !== canonicalize(allowed)) invalid();
	} catch {
		invalid();
	}
	const link = new URL("https://api.slack.com/apps");
	link.searchParams.set("new_app", "1");
	link.searchParams.set("manifest_json", JSON.stringify(allowed));
	return link.href;
}

function nextAlias(used: readonly string[]): string {
	let number = 1;
	while (used.includes(`slack-${number}`)) number++;
	return `slack-${number}`;
}

/** What the owner has to do next; it connects nothing and repeats no token or Slack error. */
export function nextSlackInstallStep(facts: SlackInstallFacts): SlackInstallStep {
	const link = createAppLink(facts.manifest);
	const disclosure = SLACK_INSTALL_DISCLOSURE;
	if (facts.disclosureVersion !== disclosure.version) return { step: "disclosure", disclosure };
	const setup = { disclosure, link, scopes: USER_SCOPES, alias: nextAlias(facts.aliases) };
	const { token } = facts;
	if (token === null) return { step: "create_app", ...setup };
	if (!token.ok) {
		if (token.error === "token_revoked")
			return { step: "replace_token", reason: "revoked", ...setup };
		if (token.error === "token_expired")
			return { step: "replace_token", reason: "expired", ...setup };
		return { step: "check_failed", ...setup };
	}
	const { scopes: granted, selfUserId, teamId } = token.identity;
	const missing = USER_SCOPES.filter((scope) => !granted.includes(scope));
	// Slack may add `identify` to a user token by itself.
	const extra = granted.some((scope) => scope !== "identify" && !USER_SCOPES.includes(scope));
	if (missing.length > 0 || extra) return { step: "fix_scopes", missing, extra, ...setup };
	if (teamId === null) return { step: "replace_token", reason: "no_workspace", ...setup };
	return { step: "confirm", workspace: teamId, user: selfUserId, ...setup };
}
