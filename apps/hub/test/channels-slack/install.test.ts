import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	SLACK_INSTALL_MANIFEST,
	SLACK_INSTALL_URL,
} from "../../../../plugins/channel-slack/src/install-manifest.ts";
import {
	nextSlackInstallStep,
	SLACK_INSTALL_DISCLOSURE,
	type SlackInstallFacts,
} from "../../src/channels/slack/install.ts";

const plugin = JSON.parse(
	readFileSync(
		new URL("../../../../plugins/channel-slack/draftyak.plugin.json", import.meta.url),
		"utf8",
	),
) as { auth: { requiredGrantedScopes: string[] } };
const scopes = SLACK_INSTALL_MANIFEST.oauth_config.scopes.user;

const next = (facts: Partial<SlackInstallFacts> = {}) =>
	nextSlackInstallStep({
		manifest: SLACK_INSTALL_MANIFEST,
		aliases: [],
		disclosureVersion: SLACK_INSTALL_DISCLOSURE.version,
		token: null,
		...facts,
	});
function changed(path: string, value: unknown): unknown {
	const manifest = structuredClone(SLACK_INSTALL_MANIFEST);
	const names = path.split(".");
	const last = names.pop() ?? "";
	let target = manifest as unknown as Record<string, unknown>;
	for (const name of names) target = target[name] as Record<string, unknown>;
	target[last] = value;
	return manifest;
}
const granted = (list: readonly string[], teamId: string | null = "TDYTEST001") => ({
	ok: true as const,
	identity: { teamId, selfUserId: "UDYTEST001", scopes: list },
});

describe("Slack installation steps", () => {
	it("gives the plugin's own prefilled link and scopes once the disclosure was read", () => {
		expect(next()).toEqual({
			step: "create_app",
			disclosure: SLACK_INSTALL_DISCLOSURE,
			link: SLACK_INSTALL_URL,
			scopes,
			alias: "slack-1",
		});
		expect(scopes).toEqual(plugin.auth.requiredGrantedScopes);
	});

	it("doesn't let an answer change the hub's own lists", () => {
		const shared = [SLACK_INSTALL_DISCLOSURE.text, ...Object.values(next())];
		expect(shared.every((value) => Object.isFrozen(value))).toBe(true);
	});

	it.each([null, 0, 2, Number.NaN])(
		"asks for the disclosure first and holds the link back when version %s was read",
		(disclosureVersion) => {
			const step = next({ disclosureVersion, token: granted(scopes) });
			expect(step).toEqual({ step: "disclosure", disclosure: SLACK_INSTALL_DISCLOSURE });
			expect(JSON.stringify(step)).not.toContain("slack.com");
		},
	);

	it("keeps each disclosure version tied to one exact text", () => {
		const { text, version } = SLACK_INSTALL_DISCLOSURE;
		expect(text.join("\n")).toContain("deleted after 90 days without activity");
		const hash = createHash("sha256").update(JSON.stringify(text)).digest("hex");
		expect({ version, hash }).toEqual({
			version: 1,
			hash: "91935da0bbbf0b65f6a9fed5185e4da6e396ede42da3eeef2312acf572c42732",
		});
	});

	it.each<[string, string, unknown]>([
		["one more user scope", "oauth_config.scopes.user", [...scopes, "search:DYTEST"]],
		["one user scope less", "oauth_config.scopes.user", scopes.slice(1)],
		["a bot scope", "oauth_config.scopes.bot", ["chat:write"]],
		["a redirect link", "oauth_config.redirect_urls", ["https://dytest.example"]],
		["another event", "settings.event_subscriptions.user_events", ["DYTEST"]],
		["an event link", "settings.event_subscriptions.request_url", "https://dytest.example"],
		["organization-wide use", "settings.org_deploy_enabled", true],
		["no Socket Mode", "settings.socket_mode_enabled", false],
		["an unknown section", "features", {}],
		["an overlong name", "display_information.name", "D".repeat(36)],
		["an empty name", "display_information.name", ""],
		["an overlong description", "display_information.description", "D".repeat(141)],
		["a control character", "display_information.description", "DYTEST\n"],
		["a value that JSON doesn't have", "oauth_config.scopes.bot", undefined],
	])("refuses a plugin manifest with %s", (_, path, value) => {
		const manifest = changed(path, value);
		expect(() => next({ manifest })).toThrow(/^INVALID_INPUT$/);
		expect(() => next({ manifest, disclosureVersion: null })).toThrow(/^INVALID_INPUT$/);
	});

	it.each([[undefined], [null], ["DYTEST"], [[]], [{ display_information: null }]])(
		"refuses %j as a plugin manifest",
		(manifest) => {
			expect(() => next({ manifest })).toThrow(/^INVALID_INPUT$/);
		},
	);

	it.each([
		[[], "slack-1"],
		[["work", "slack-10"], "slack-1"],
		[["slack-1"], "slack-2"],
		[["slack-3", "slack-1"], "slack-2"],
		[["slack-2", "slack-1", "slack-3"], "slack-4"],
	])("next to the accounts %j suggests %s", (aliases, alias) => {
		expect(next({ aliases })).toMatchObject({ alias });
	});

	it("names every missing scope and no granted one", () => {
		const some = scopes.filter((scope) => scope !== "im:history" && scope !== "chat:write");
		expect(next({ token: granted(some) })).toMatchObject({
			step: "fix_scopes",
			missing: ["im:history", "chat:write"],
			extra: false,
		});
		expect(next({ token: granted([]) })).toMatchObject({ step: "fix_scopes", missing: scopes });
		expect(next({ token: granted(["chat:write:user"]) })).toMatchObject({ missing: scopes });
	});

	it("refuses a token that may do more than the app asks for, without repeating its scopes", () => {
		const step = next({ token: granted([...scopes, "admin:DYTEST"]) });
		expect(step).toMatchObject({ step: "fix_scopes", missing: [], extra: true });
		expect(JSON.stringify(step)).not.toContain("admin:DYTEST");
	});

	it("asks the owner to confirm the workspace and member once all scopes are granted", () => {
		expect(next({ token: granted(["identify", ...scopes].reverse()) })).toMatchObject({
			step: "confirm",
			workspace: "TDYTEST001",
			user: "UDYTEST001",
		});
	});

	it("asks for another token when Slack accepted this one but named no workspace", () => {
		expect(next({ token: granted(scopes, null) })).toEqual({
			...next(),
			step: "replace_token",
			reason: "no_workspace",
		});
	});

	it("tells a revoked token from an expired one", () => {
		const check = (error: string) => next({ token: { ok: false, error } });
		expect(check("token_revoked")).toMatchObject({ step: "replace_token", reason: "revoked" });
		expect(check("token_expired")).toMatchObject({ step: "replace_token", reason: "expired" });
	});

	it.each(["invalid_auth", "ratelimited", "", "constructor", "token_revoked DYTEST"])(
		"reports the Slack error %j only as a failed check",
		(error) => {
			const step = next({ token: { ok: false, error } });
			expect(step).toEqual({ ...next(), step: "check_failed" });
		},
	);

	it("leaves out everything else that came with the token", () => {
		const secret = "DYTEST-user-token";
		const token = Object.assign(granted(scopes), { secret });
		Object.assign(token.identity, { secret });
		expect(JSON.stringify(next({ token }))).not.toContain(secret);
	});
});
