import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	SLACK_INSTALL_MANIFEST,
	SLACK_INSTALL_URL,
} from "../../../../../plugins/channel-slack/src/install-manifest.ts";
import {
	nextSlackInstallStep,
	SLACK_INSTALL_DISCLOSURE,
	type SlackInstallFacts,
} from "../../../../hub/src/channels/slack/install.ts";
import { SlackInstall } from "./SlackInstall.tsx";

afterEach(cleanup);

const scopes = SLACK_INSTALL_MANIFEST.oauth_config.scopes.user;
const { text: disclosure, version } = SLACK_INSTALL_DISCLOSURE;
const answer = (
	token: SlackInstallFacts["token"] = null,
	disclosureVersion: number | null = version,
) =>
	nextSlackInstallStep({
		manifest: SLACK_INSTALL_MANIFEST,
		aliases: ["slack-1"],
		disclosureVersion,
		token,
	});
const accepted = (granted: readonly string[], teamId: string | null = "TDYTEST001") =>
	answer({ ok: true, identity: { teamId, selfUserId: "UDYTEST001", scopes: granted } });
const refused = (error: string) => answer({ ok: false, error });

function show(step: unknown) {
	const actions = { onDisclosureRead: vi.fn(), onOpenLink: vi.fn(), onCheckAgain: vi.fn() };
	const view = render(createElement(SlackInstall, { step, ...actions }));
	return { ...actions, ...view };
}
const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => act(async () => void fireEvent.click(button(name)));
const statusText = () => screen.getByRole("status").textContent;

describe("Slack installation screen", () => {
	it("shows only the disclosure until the owner says they read it", async () => {
		const { container, onDisclosureRead, onOpenLink } = show(answer(null, null));
		for (const line of disclosure) expect(screen.getByText(line)).toBeDefined();
		expect(container.innerHTML).not.toContain("slack.com");
		expect(screen.getAllByRole("button")).toEqual([button("I have read this")]);
		expect(onDisclosureRead).not.toHaveBeenCalled();
		await click("I have read this");
		expect(onDisclosureRead.mock.calls).toEqual([[version]]);
		expect(onOpenLink).not.toHaveBeenCalled();
	});

	it("keeps the disclosure above the link and opens the link only on a click", async () => {
		const { container, onOpenLink } = show(answer());
		const open = button("Create the app in Slack");
		for (const line of disclosure) {
			const position = screen.getByText(line).compareDocumentPosition(open);
			expect(position).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
		}
		expect(container.querySelector("[href],[src],iframe")).toBeNull();
		expect(onOpenLink).not.toHaveBeenCalled();
		await click("Create the app in Slack");
		expect(onOpenLink.mock.calls).toEqual([[SLACK_INSTALL_URL]]);
	});

	it("lists every permission the link asks for and the suggested account name", () => {
		const { container } = show(answer());
		for (const scope of scopes) expect(screen.getByText(scope).tagName).toBe("CODE");
		expect(container.textContent).toContain("suggested account name is slack-2");
	});

	it.each([
		["the disclosure", answer(null, null)],
		["the new app", answer()],
		["missing permissions", accepted([])],
		["a revoked token", refused("token_revoked")],
		["a failed check", refused("DYTEST")],
		["the confirmation", accepted(scopes)],
	])("offers no field for a token at %s", (_, step) => {
		const { container } = show(step);
		expect(screen.queryByRole("alert")).toBeNull();
		expect(
			container.querySelector("input,textarea,select,form,[contenteditable],[role=textbox]"),
		).toBeNull();
	});

	it.each([
		["the new app", answer()],
		["the confirmation", accepted(scopes)],
	])("says where the tokens are and where to enter them at %s", (_, step) => {
		const { container } = show(step);
		expect(container.textContent).toContain("copy the user token from OAuth & Permissions");
		expect(container.textContent).toContain(
			"Enter tokens only in the DraftYak command line or the approval window, never in this web app.",
		);
	});

	it("tells the owner not to approve a workspace or a member that isn't theirs", () => {
		show(accepted(scopes));
		expect(statusText()).toBe(
			"Slack accepted the token for workspace TDYTEST001 and member UDYTEST001. If both are yours, approve the account slack-2 in the command line or the approval window. If either isn't, don't approve it and enter another token.",
		);
	});

	it("names each missing permission and only those", () => {
		show(accepted(scopes.filter((scope) => scope !== "im:history" && scope !== "chat:write")));
		const missing = within(screen.getByRole("status")).getAllByRole("listitem");
		expect(missing.map((item) => item.textContent)).toEqual([
			"im:history: read your direct messages",
			"chat:write: post messages as you",
		]);
		expect(statusText()).toContain("Add them to the app's user token scopes");
	});

	it("tells the owner when the token allows more than was asked for", () => {
		show(accepted([...scopes, "admin:DYTEST"]));
		expect(statusText()).toBe(
			"The token allows more than DraftYak asks for. Create a new app with the button below and enter its token.",
		);
	});

	it("tells a revoked, an expired and an unconfirmed token apart", () => {
		show(refused("token_revoked"));
		expect(statusText()).toContain("was revoked or the app was removed");
		cleanup();
		show(refused("token_expired"));
		expect(statusText()).toContain("has expired");
		cleanup();
		show(refused("ratelimited"));
		expect(statusText()).toContain("nothing was connected");
	});

	it("asks for a token of one workspace when Slack named none", () => {
		show(accepted(scopes, null));
		expect(statusText()).toBe(
			"Slack accepted the token but named no workspace. Install the app to one workspace and enter the token from there.",
		);
	});

	it("shows what Slack answered as text only", () => {
		const hostile = "<img/src=x/onerror=alert(1)>";
		const { container } = show(accepted(scopes, hostile));
		expect(screen.getByText(hostile).tagName).toBe("BDI");
		expect(container.querySelector("img,a,script,[src],[href],[onerror]")).toBeNull();
		expect(screen.queryByRole("button", { name: "Create the app in Slack" })).toBeNull();
	});

	const manifestLink = (change: (text: string) => string) => {
		const link = new URL("https://api.slack.com/apps?new_app=1");
		link.searchParams.set("manifest_json", change(JSON.stringify(SLACK_INSTALL_MANIFEST)));
		return link.href;
	};
	it.each([
		["another host", SLACK_INSTALL_URL.replace("api.slack.com", "api.slack.com.dytest.example")],
		["a user name", SLACK_INSTALL_URL.replace("https://", "https://api.slack.com@")],
		["no encryption", SLACK_INSTALL_URL.replace("https:", "http:")],
		["a script", "javascript:alert(1)"],
		["another page", SLACK_INSTALL_URL.replace("/apps", "/apps/dytest")],
		["one more parameter", `${SLACK_INSTALL_URL}&redirect=dytest`],
		["a fragment", `${SLACK_INSTALL_URL}#dytest`],
		["no app settings", "https://api.slack.com/apps?new_app=1"],
		["an unlisted permission", manifestLink((text) => text.replace("im:read", "admin"))],
		["fewer permissions", manifestLink((text) => text.replace('"im:read",', ""))],
		["a bot", manifestLink((text) => text.replace('"user":', '"bot":["chat:write"],"user":'))],
		[
			"a redirect",
			manifestLink((text) => text.replace('{"scopes"', '{"redirect_urls":["x"],"scopes"')),
		],
		["another event", manifestLink((text) => text.replace("message.im", "app_mention"))],
		["organization-wide use", manifestLink((text) => text.replace("false", "true"))],
		["a hidden first value", manifestLink((text) => text.replace("{", '{"settings":{},'))],
	])("refuses a link with %s", (_, link) => {
		expect(manifestLink((text) => text)).toBe(SLACK_INSTALL_URL);
		expect(link).not.toBe(SLACK_INSTALL_URL);
		show({ ...answer(), link });
		expect(screen.getByRole("alert").textContent).toBe("Slack setup is unavailable.");
		expect(screen.queryByRole("button")).toBeNull();
	});

	it.each([
		["a link beside an unread disclosure", { ...answer(null, null), link: SLACK_INSTALL_URL }],
		["no disclosure", { ...answer(), disclosure: undefined }],
		["an empty disclosure", { ...answer(), disclosure: { version: 1, text: [] } }],
		["an unlisted permission", { ...answer(), scopes: [...scopes, "admin"] }],
		["an unknown missing permission", { ...accepted([]), missing: ["<b>admin</b>"] }],
		["an unexpected account name", { ...answer(), alias: "DYTEST" }],
		["a workspace id with a space", { ...accepted(scopes), workspace: "T DYTEST" }],
		["a token", { ...answer(), token: "DYTEST-user-token" }],
		["an unknown step", { ...answer(), step: "connected" }],
		["nothing", undefined],
	])("refuses an answer with %s", (_, step) => {
		const { container } = show(step);
		expect(container.textContent).toBe("Connect SlackSlack setup is unavailable.");
	});

	it("says that an action failed without its details and lets the owner try again", async () => {
		const { container, onCheckAgain, onOpenLink } = show(refused("DYTEST"));
		onOpenLink.mockRejectedValueOnce(new Error("DYTEST detail"));
		await click("Create the app in Slack");
		expect(screen.getByRole("alert").textContent).toBe("That did not work. Try again.");
		expect(container.textContent).not.toContain("DYTEST");
		await click("Check again");
		expect(onCheckAgain).toHaveBeenCalledTimes(1);
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("drops an old failure when the next step arrives", async () => {
		const { rerender, ...actions } = show(answer(null, null));
		actions.onDisclosureRead.mockRejectedValueOnce(new Error("DYTEST"));
		await click("I have read this");
		expect(screen.getByRole("alert")).toBeDefined();
		rerender(createElement(SlackInstall, { step: answer(), ...actions }));
		expect(button("Create the app in Slack")).toBeDefined();
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("runs one action at a time and keeps the focus on its button", async () => {
		const { onCheckAgain, onOpenLink } = show(answer());
		const open = button("Create the app in Slack");
		let finish = () => {};
		onOpenLink.mockReturnValueOnce(new Promise<void>((resolve) => (finish = resolve)));
		open.focus();
		await act(async () => {
			open.click();
			open.click();
		});
		expect(statusText()).toBe("Please wait.");
		expect(open.getAttribute("aria-disabled")).toBe("true");
		expect(document.activeElement).toBe(open);
		await click("Check again");
		expect(onOpenLink).toHaveBeenCalledTimes(1);
		expect(onCheckAgain).not.toHaveBeenCalled();
		await act(async () => finish());
		expect(screen.queryByRole("status")).toBeNull();
		await click("Check again");
		expect(onCheckAgain).toHaveBeenCalledTimes(1);
	});

	it.each([
		["the next step", answer()],
		["an answer it refuses", undefined],
	])("moves the focus from the old step to the heading at %s", (_, later) => {
		const { rerender, ...actions } = show(answer(null, null));
		button("I have read this").focus();
		rerender(createElement(SlackInstall, { step: later, ...actions }));
		expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Connect Slack" }));
	});

	it("takes no focus that wasn't in the old step and keeps it while the step stays the same", () => {
		const { rerender, ...actions } = show(answer());
		const update = (step: unknown) => rerender(createElement(SlackInstall, { step, ...actions }));
		update(refused("DYTEST"));
		expect(document.activeElement).toBe(document.body);
		button("Check again").focus();
		update(refused("DYTEST"));
		expect(document.activeElement).toBe(button("Check again"));
	});
});
