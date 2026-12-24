import { ProviderId } from "@draftyak/protocol/normalized-change";
import * as z from "zod";

/** The only Slack permissions this screen presents; an answer with any other is refused. */
export const SCOPE_MEANINGS = {
	"channels:history": "read messages in the public channels you are in",
	"channels:read": "see public channels and their details",
	"groups:history": "read messages in the private channels you are in",
	"groups:read": "see the private channels you are in",
	"im:history": "read your direct messages",
	"im:read": "see who your direct messages are with",
	"mpim:history": "read your group direct messages",
	"mpim:read": "see who is in your group direct messages",
	"users:read": "see the profiles of workspace members",
	"chat:write": "post messages as you",
} as const;
export type SlackScope = keyof typeof SCOPE_MEANINGS;

interface Disclosure {
	readonly version: number;
	readonly text: readonly string[];
}
interface Setup {
	readonly disclosure: Disclosure;
	readonly link: string;
	readonly scopes: readonly SlackScope[];
	readonly alias: string;
}
export type InstallStep =
	| { readonly step: "disclosure"; readonly disclosure: Disclosure }
	| (Setup &
			(
				| { readonly step: "create_app" | "check_failed" }
				| {
						readonly step: "replace_token";
						readonly reason: "revoked" | "expired" | "no_workspace";
				  }
				| {
						readonly step: "fix_scopes";
						readonly missing: readonly SlackScope[];
						readonly extra: boolean;
				  }
				| { readonly step: "confirm"; readonly workspace: string; readonly user: string }
			));

const Scope = z.enum(Object.keys(SCOPE_MEANINGS) as [SlackScope, ...SlackScope[]]);
const Scopes = z.array(Scope).max(10);
const disclosure = z.strictObject({
	version: z.int().positive(),
	text: z.array(z.string().min(1).max(500)).min(1).max(20),
});
const setup = {
	disclosure,
	link: z.string().max(4_096),
	scopes: Scopes.min(1),
	alias: z.string().regex(/^slack-[1-9]\d{0,5}$/),
};
const Step: z.ZodType<InstallStep> = z.discriminatedUnion("step", [
	z.strictObject({ step: z.literal("disclosure"), disclosure }),
	z.strictObject({ step: z.enum(["create_app", "check_failed"]), ...setup }),
	z.strictObject({
		step: z.literal("replace_token"),
		reason: z.enum(["revoked", "expired", "no_workspace"]),
		...setup,
	}),
	z.strictObject({ step: z.literal("fix_scopes"), missing: Scopes, extra: z.boolean(), ...setup }),
	z.strictObject({ step: z.literal("confirm"), workspace: ProviderId, user: ProviderId, ...setup }),
]);
const SlackApp = z.strictObject({
	_metadata: z.strictObject({ major_version: z.literal(1) }),
	display_information: z.strictObject({ name: z.string(), description: z.string() }),
	oauth_config: z.strictObject({ scopes: z.strictObject({ user: Scopes }) }),
	settings: z.strictObject({
		event_subscriptions: z.strictObject({
			user_events: z
				.array(z.enum(["message.channels", "message.groups", "message.im", "message.mpim"]))
				.max(4),
		}),
		org_deploy_enabled: z.literal(false),
		socket_mode_enabled: z.literal(true),
		token_rotation_enabled: z.literal(false),
		is_mcp_enabled: z.literal(false),
	}),
});

/** True only for Slack's own app page, prefilled with exactly the permissions on the screen. */
function opensListedApp(link: string, scopes: readonly SlackScope[]): boolean {
	const app: unknown = JSON.parse(new URL(link).searchParams.get("manifest_json") ?? "null");
	const expected = new URL("https://api.slack.com/apps");
	expected.searchParams.set("new_app", "1");
	expected.searchParams.set("manifest_json", JSON.stringify(app));
	return (
		link === expected.href && SlackApp.parse(app).oauth_config.scopes.user.join() === scopes.join()
	);
}

export function readInstallStep(value: unknown): InstallStep | null {
	try {
		const step = Step.parse(value);
		return step.step === "disclosure" || opensListedApp(step.link, step.scopes) ? step : null;
	} catch {
		return null;
	}
}
