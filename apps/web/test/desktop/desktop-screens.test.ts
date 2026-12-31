// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement, StrictMode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { DesktopScreens } from "../../src/desktop/DesktopScreens.tsx";
import {
	auditEvent,
	auditPage,
	closeDesktopFixtures,
	type DesktopFixture,
	desktopFixture,
	device,
	devicePage,
	digest,
	id,
	plugin,
	pluginList,
	reply,
	settings,
	status,
	THIS_DEVICE,
	without,
} from "./desktop-fixtures.ts";

const SCREENS = ["Devices", "Plugins", "Security", "Audit log", "Time zone"];
const pending = device(3, {
	name: "dytest-new-laptop",
	capabilities: [],
	confirmedEpoch: null,
	keyClass: null,
});

function open(change: (input: DesktopFixture) => void = () => {}): DesktopFixture {
	const input = desktopFixture();
	change(input);
	render(createElement(DesktopScreens, { controller: input.controller }));
	return input;
}
const button = (name: string): HTMLElement => screen.getByRole("button", { name });
const disabled = (name: string): string | null => button(name).getAttribute("aria-disabled");
const region = (): HTMLElement => screen.getByRole("region");
const utc = (at: number): string =>
	`${new Date(at).toISOString().slice(0, 19).replace("T", " ")} UTC`;
const statusLine = (): string => region().querySelector('[role="status"]')?.textContent ?? "";
async function go(label: string, said: RegExp): Promise<void> {
	fireEvent.click(button(label));
	await waitFor(() => expect(statusLine()).toMatch(said));
}
/** The value beside a term in the list that a heading's row, or the whole screen, shows. */
function fact(term: string, within_: HTMLElement = region()): string {
	const terms = [...within_.querySelectorAll("dt")].filter((each) => each.textContent === term);
	expect(terms).toHaveLength(1);
	return terms[0]?.nextElementSibling?.textContent ?? "";
}
function row(name: string | RegExp): HTMLElement {
	const item = screen.getByRole("heading", { level: 3, name }).closest("li");
	if (item === null) throw new Error("DYTEST no row");
	return item;
}
async function refresh(input: DesktopFixture): Promise<void> {
	await act(() => input.controller.refetch(new AbortController().signal).catch(() => {}));
}

afterEach(async () => {
	cleanup();
	await closeDesktopFixtures();
});

describe("DesktopScreens", () => {
	it("opens on the devices and names every screen in one navigation", async () => {
		const input = open();
		const nav = screen.getByRole("navigation", { name: "Desktop screens" });
		expect(
			within(nav)
				.getAllByRole("button")
				.map((each) => each.textContent),
		).toEqual(SCREENS);
		expect(statusLine()).toBe("Loading devices.");
		await screen.findByRole("heading", { level: 3, name: "dytest-desktop-2" });
		expect(statusLine()).toBe("Page 1. Devices on this page: 2.");
		expect(screen.getByRole("region", { name: "Devices" })).toBe(region());
		expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
		expect(screen.queryByRole("navigation", { name: "Pages" })).toBeNull();
		expect(input.asked()).toEqual(["status", "pageDevices"]);
	});

	it("switches screens from the keyboard's place and says what loads", async () => {
		open();
		for (const [label, loading, ready] of [
			["Plugins", "Loading plugins.", /reports: 1/],
			["Security", "Loading the security status.", /reported/],
			["Audit log", "Loading the audit log.", /Events on this page: 1/],
			["Time zone", "Loading the time zone.", /reported/],
			["Devices", "Loading devices.", /Devices on this page: 2/],
		] as const) {
			button(label).focus();
			fireEvent.click(button(label));
			expect(statusLine()).toBe(loading);
			await waitFor(() => expect(statusLine()).toMatch(ready));
			expect(document.activeElement).toBe(button(label));
			expect(screen.getByRole("heading", { level: 2 }).textContent).toBe(label);
			const current = screen.getAllByRole("button").filter((each) => each.ariaCurrent === "page");
			expect(current.map((each) => each.textContent)).toEqual([label]);
		}
	});

	it("stops reading when it leaves the page, also when React mounts it twice", async () => {
		const input = desktopFixture();
		const view = render(
			createElement(
				StrictMode,
				null,
				createElement(DesktopScreens, { controller: input.controller }),
			),
		);
		await screen.findByRole("heading", { level: 3, name: "dytest-desktop-2" });
		view.unmount();
		expect(input.controller.getSnapshot()).toMatchObject({ status: "hidden", view: null });
		input.asked();
		await input.controller.refetch(new AbortController().signal);
		expect(input.asked()).toEqual([]);
	});

	it.each([
		["not confirmed", { ...status, confirmed: false, capabilities: [] }, 200, /not confirmed/],
		["not allowed", without("read"), 200, /does not let this device/],
		["not provided", status, 404, /does not provide this information yet/],
		["malformed", status, { devices: "DYTEST-private" }, /failed its checks/],
		["unavailable", status, undefined, /not available/],
	])(
		"says when it is %s and recovers from the same button",
		async (_name, access, answer, text) => {
			const input = open(({ answers }) => {
				answers.status = access;
				answers.pageDevices = answer;
			});
			const alert = await screen.findByRole("alert");
			expect(alert.textContent).toMatch(text);
			expect(document.body.textContent).not.toContain("DYTEST-private");
			expect(screen.queryByRole("heading", { level: 3 })).toBeNull();
			const retry = button("Try again");
			retry.focus();
			input.answers.status = status;
			input.answers.pageDevices = devicePage([device(1)]);
			fireEvent.click(retry);
			await screen.findByRole("heading", { level: 3 });
			expect(screen.queryByRole("alert")).toBeNull();
			expect(document.activeElement).toBe(retry);
			expect(retry.textContent).toBe("Refresh");
		},
	);

	it("keeps the page and the pressed button in place while the next page loads", async () => {
		const input = open(({ bridge }) => {
			const answer = bridge.answer;
			bridge.answer = (call, signal) =>
				call.operation === "pageDevices"
					? reply(call.id === null ? devicePage([device(1)], id(1)) : devicePage([device(2)]))
					: answer(call, signal);
		});
		await screen.findByRole("navigation", { name: "Pages" });
		expect([disabled("Previous page"), disabled("Next page")]).toEqual(["true", "false"]);
		const release = input.hold("pageDevices");
		const next = button("Next page");
		next.focus();
		fireEvent.click(next);
		expect(statusLine()).toBe("Loading devices.");
		expect(row(/dytest-desktop-1/).closest("[aria-busy]")?.ariaBusy).toBe("true");
		expect(disabled("Next page")).toBe("true");
		fireEvent.click(next);
		release();
		await screen.findByRole("heading", { level: 3, name: "dytest-desktop-2" });
		expect(statusLine()).toBe("Page 2. Devices on this page: 1.");
		expect(document.activeElement).toBe(next);
		expect([disabled("Previous page"), disabled("Next page")]).toEqual(["false", "true"]);
		expect(input.asked().filter((operation) => operation === "pageDevices")).toHaveLength(2);
	});

	it.each([
		["keeps", "heading", () => {}],
		// The window lost focus to the review window, but the page kept its focused control.
		["keeps in the background", "heading", (review: HTMLElement) => fireEvent.blur(review)],
		["left", "body", (review: HTMLElement) => review.blur()],
	])(
		"moves focus to the heading when an update removes a control that %s focus",
		async (_name, to, leave) => {
			const input = open(({ answers }) => {
				answers.pageDevices = devicePage([device(1), pending]);
			});
			const review = await screen.findByRole("button", { name: "Review dytest-new-laptop" });
			act(() => review.focus());
			leave(review);
			input.answers.pageDevices = devicePage([device(1), device(3, { name: pending.name })]);
			await refresh(input);
			expect(review.isConnected).toBe(false);
			expect(fact("May do now", row("dytest-new-laptop"))).toContain("Approve sends");
			expect(document.activeElement).toBe(
				to === "body" ? document.body : screen.getByRole("heading", { level: 2 }),
			);
		},
	);

	it("says when the list ends before the hub's does", async () => {
		const input = desktopFixture();
		input.answers.pageAudit = auditPage([auditEvent(9)], id(9));
		input.controller.show("audit");
		await waitFor(() => expect(input.controller.getSnapshot().status).toBe("ready"));
		const last = { ...input.controller.getSnapshot(), canNext: false, limitReached: true };
		render(
			createElement(DesktopScreens, {
				controller: {
					getSnapshot: () => last,
					subscribe: () => () => {},
					show: () => {},
					hide: () => {},
				},
			}),
		);
		expect(disabled("Next page")).toBe("true");
		expect(screen.getByText("More entries exist, but this list ends here.")).toBeDefined();
	});

	it("puts only operation names, ids and the owner's settings on the wire", async () => {
		const hostile = `<a href="https://attacker.example/">dytest</a>`;
		const input = open(({ answers }) => {
			answers.pageDevices = devicePage([device(1, { name: hostile }), pending], pending.id);
			answers.listPlugins = pluginList(
				plugin({ candidate: { versionId: id(42), version: "1.3.0" } }),
			);
			answers.pageAudit = auditPage([auditEvent(9)], id(9));
			answers.putOwnerSettings = settings;
		});
		await screen.findByRole("heading", { level: 3, name: /dytest-new-laptop/ });
		for (const label of SCREENS) {
			await go(label, /[.]$|^$/);
			await waitFor(() => expect(region().querySelector('[aria-busy="false"]')).not.toBeNull());
			expect(
				region().querySelectorAll("a, form, input, textarea, iframe, img, [href], [src]"),
			).toHaveLength(0);
			for (const control of within(region()).getAllByRole("button")) {
				if (!control.isConnected) continue;
				fireEvent.click(control);
				await waitFor(() => expect(input.controller.getSnapshot().status).toBe("ready"));
				await waitFor(() =>
					expect(input.controller.getSnapshot().review?.status).not.toBe("checking"),
				);
			}
		}
		for (const { call } of input.bridge.calls) {
			expect(Object.keys(call)).toEqual(["operation", "id", "before", "body"]);
			expect(call.id === null || /^[0-9A-Z]{26}$/.test(call.id)).toBe(true);
			expect(call.before).toBeNull();
			if (call.operation !== "putOwnerSettings") expect(call.body).toBeNull();
		}
		expect(input.bridge.reviews).toEqual([
			{ kind: "pair-confirm", ids: [pending.id], preset: "desktop" },
			{ kind: "plugin.upgrade", ids: [id(40), id(42)] },
		]);
	});
});

describe("devices", () => {
	it("shows what each device may do, its keys and its state", async () => {
		open(({ answers }) => {
			answers.pageDevices = devicePage([
				device(1),
				device(2, { capabilities: ["read", "draft"] }),
				pending,
				device(4, { capabilities: [], confirmedEpoch: 3 }),
				device(5, { capabilities: [], revoked: true }),
				device(6, { capabilities: [], keyClass: "dev" }),
			]);
		});
		await screen.findByRole("heading", { name: "dytest-desktop-1" });
		expect(screen.getAllByText(/device you are using/)).toHaveLength(1);
		expect(row(/desktop-1/).textContent).toContain("This is the device you are using. Confirmed.");
		expect(fact("Private keys", row(/desktop-1/))).toBe("In the system's credential store");
		expect(fact("May do now", row(/desktop-2/))).toBe("Read conversationsWrite drafts");
		expect(fact("Transport key SHA-256", row(/desktop-2/))).toBe(digest(2));
		expect(fact("Approval key", row(/desktop-2/))).toBe(device(2).approvalKey);
		expect(fact("Paired", row(/desktop-2/))).toBe(utc(device(2).pairedAt));
		expect(row("dytest-new-laptop").textContent).toContain("Not confirmed yet.");
		expect(fact("May do now", row("dytest-new-laptop"))).toBe("Nothing");
		expect(fact("Private keys", row("dytest-new-laptop"))).toBe("Not reported");
		expect(row(/desktop-4/).textContent).toContain("no access until it is paired again");
		expect(row(/desktop-5/).textContent).toContain("Revoked.");
		expect(row(/desktop-6/).textContent).toContain("It has test keys, so it has no access.");
		expect(fact("Private keys", row(/desktop-6/))).toContain("Test keys");
		expect(
			screen.getAllByRole("button", { name: /^Review / }).map((each) => each.textContent),
		).toEqual(["Review dytest-new-laptop", "Review dytest-desktop-4"]);
	});

	it("marks this device outside the names, which each device chooses", async () => {
		const name = "dytest-desktop-1 (this device)";
		open(({ answers }) => {
			answers.pageDevices = devicePage([device(1), device(2, { name })]);
		});
		await screen.findByRole("heading", { name });
		expect(row("dytest-desktop-1").textContent).toContain("device you are using");
		expect(row(name).textContent).not.toContain("device you are using");
	});

	it("makes hidden characters in a name visible and names a blank one", async () => {
		const [override, space] = [0x202e, 0x200b].map((point) => String.fromCodePoint(point));
		const joined = `dytest ${String.fromCodePoint(0x1f468, 0x200d, 0x1f4bb, 0xfe0f)}`;
		open(({ answers }) => {
			answers.pageDevices = devicePage([
				device(1, { name: `dytest${override}pot${space}pal` }),
				device(2, { name: joined }),
				device(3, { name: " " }),
				device(4, { name: String.fromCodePoint(0x200d, 0xfe0f, 0x2800) }),
			]);
		});
		await screen.findByRole("heading", { name: "dytest[U+202E]pot[U+200B]pal" });
		const names = screen.getAllByRole("heading", { level: 3 });
		expect(names.map((each) => each.querySelector("bdi")?.textContent).slice(1)).toEqual([
			joined,
			"Unnamed device",
			"Unnamed device",
		]);
	});

	it("opens a waiting device's review once and says what happened beside it", async () => {
		const input = open(({ answers }) => {
			answers.pageDevices = devicePage([device(1), pending]);
		});
		const review = await screen.findByRole("button", { name: "Review dytest-new-laptop" });
		const said = within(row("dytest-new-laptop")).getByRole("status");
		expect([said.textContent, review.getAttribute("aria-describedby")]).toEqual(["", said.id]);
		fireEvent.click(review);
		fireEvent.click(review);
		expect(said.textContent).toBe("Checking with the hub.");
		expect(review.getAttribute("aria-disabled")).toBe("true");
		await waitFor(() => expect(said.textContent).toMatch(/opened in its own window/));
		expect(input.bridge.reviews).toHaveLength(1);
		input.answers.pageDevices = devicePage([device(1), device(3, { name: pending.name })]);
		await refresh(input);
		expect(within(row("dytest-new-laptop")).queryByRole("status")).toBeNull();
	});

	it.each([
		["FORBIDDEN", /does not let this device open.*Code: FORBIDDEN$/],
		["NOT_FOUND", /changed after it was shown.*Code: NOT_FOUND$/],
		["PANEL_BUSY", /still busy.*Code: PANEL_BUSY$/],
		["DEVICE_NOT_CONFIRMED", /not confirmed this device.*Code: DEVICE_NOT_CONFIRMED$/],
		["OPERATION_DIGEST_MISMATCH", /failed its checks.*Code: OPERATION_DIGEST_MISMATCH$/],
		["HUB_UNREACHABLE", /could not be opened[.] Your hub didn't answer.*Code: HUB_UNREACHABLE$/],
		["APPROVAL_WINDOW_UNAVAILABLE", /opened[.] Try again[.] Code: APPROVAL_WINDOW_UNAVAILABLE$/],
		["OPERATION_NOT_SHOWN", /opened[.] This app can't show all of this request[.] Update/],
		["PAIR_DIGITS_DIFFERED", /opened[.] You said that this device shows other digits[.] Pair/],
		["DYTEST-private", /could not be opened[.] Try again[.]$/],
	])("shows fixed text for the native answer %s", async (answer, text) => {
		open(({ answers, bridge }) => {
			answers.pageDevices = devicePage([device(1), pending]);
			bridge.review = () => answer;
		});
		fireEvent.click(await screen.findByRole("button", { name: "Review dytest-new-laptop" }));
		await waitFor(() =>
			expect(within(row("dytest-new-laptop")).getByRole("status").textContent).toMatch(text),
		);
		expect(document.body.textContent).not.toContain("DYTEST-private");
	});

	it("says that a chosen device is gone after the list changed", async () => {
		const input = open(({ answers }) => {
			answers.pageDevices = devicePage([device(1), pending]);
		});
		const review = await screen.findByRole("button", { name: "Review dytest-new-laptop" });
		review.focus();
		input.answers.status = { ...status, epoch: 5 };
		input.answers.pageDevices = {
			epoch: 5,
			devices: [device(1, { confirmedEpoch: 5 })],
			nextId: null,
		};
		fireEvent.click(review);
		await waitFor(() => expect(statusLine()).toMatch(/The entry you chose is no longer here[.]$/));
		expect(input.bridge.reviews).toEqual([]);
		expect(document.activeElement).toBe(screen.getByRole("heading", { level: 2 }));
	});

	it("offers no review to a device that could not grant every right", async () => {
		open(({ answers }) => {
			answers.status = without("admin");
			answers.pageDevices = devicePage([device(1, { capabilities: ["read"] }), pending]);
		});
		await screen.findByRole("heading", { name: "dytest-new-laptop" });
		expect(screen.queryByRole("button", { name: /^Review/ })).toBeNull();
		expect(row("dytest-new-laptop").textContent).toContain("holds every right");
	});

	it("handles an empty page", async () => {
		open(({ answers }) => {
			answers.pageDevices = devicePage([]);
		});
		await screen.findByText("No devices on this page.");
	});
});

describe("plugins", () => {
	async function plugins(change: (input: DesktopFixture) => void): Promise<DesktopFixture> {
		const input = open(change);
		await go("Plugins", /reports/);
		return input;
	}

	it("shows trust, runtime, isolation, network rules and hashes of a built-in plugin", async () => {
		await plugins(() => {});
		const gmail = row("Gmail");
		expect(gmail.textContent).toContain("Installed, not turned on.");
		expect(
			[
				"Version",
				"Trust",
				"Runtime",
				"Isolation",
				"Data it handles",
				"Network profile",
				"Hosts it may reach",
				"May do there",
				"Package",
				"Manifest SHA-256",
				"Network rules SHA-256",
				"Send template SHA-256",
				"Declared functions SHA-256",
			].map((term) => fact(term, gmail)),
		).toEqual([
			"1.2.3",
			"First-party, shipped with this app",
			"Node.js",
			"Standard: its own process and files, and the network only through the hub",
			"gmail.metadatagmail.content",
			"gmail-v1",
			"gmail.example.testwww.example.test",
			"Read, Organize, Send",
			plugin().digests.package,
			digest(10),
			digest(11),
			digest(12),
			"Not reported",
		]);
	});

	it("always lists exactly the five built-in plugins and offers nothing else", async () => {
		await plugins(({ answers }) => {
			answers.listPlugins = pluginList();
		});
		expect(screen.getAllByRole("heading", { level: 3 }).map((each) => each.textContent)).toEqual([
			"Gmail",
			"Slack",
			"Messages API",
			"Responses API",
			"Chat Completions API",
		]);
		expect(screen.getAllByText("The hub does not report this plugin.")).toHaveLength(5);
		expect(
			within(region())
				.getAllByRole("button")
				.map((each) => each.textContent),
		).toEqual(["Refresh"]);
	});

	it.each([
		["available", "1.2.3", "Not installed.", "Review the installation of Gmail"],
		["staged", "1.2.3", "Installed, not turned on.", "Review the installation of Gmail"],
		["disabled", "1.2.3", "Turned off.", "Review turning Gmail on again"],
		["quarantined", "1.2.3", "Blocked by the hub.", "Review turning Gmail on again"],
		["enabled", "1.3.0", "On.", "Review the update of Gmail to 1.3.0"],
	] as const)("names the review that an %s plugin offers", async (state, version, text, label) => {
		const versionId = version === "1.2.3" ? id(41) : id(42);
		const input = await plugins(({ answers }) => {
			answers.listPlugins = pluginList(plugin({ state, candidate: { versionId, version } }));
		});
		expect(row("Gmail").textContent).toContain(text);
		fireEvent.click(button(label));
		await waitFor(() => expect(input.bridge.reviews).toHaveLength(1));
		expect(input.bridge.reviews[0]?.ids).toEqual([id(40), versionId]);
	});

	it.each([
		["the version from the backup", id(41), "1.2.3", "Review the installation of Gmail"],
		["a newer version", id(42), "1.3.0", "Review the update of Gmail to 1.3.0"],
	])("asks for a new approval after a restore, for %s", async (_, versionId, version, label) => {
		await plugins(({ answers }) => {
			answers.listPlugins = pluginList(
				plugin({ restored: true, candidate: { versionId, version } }),
			);
		});
		const shown = row("Gmail").textContent;
		expect(shown).toContain("Approve it again: this hub was restored from a backup.");
		expect(shown).not.toContain("Installed, not turned on.");
		expect(button(label)).toBeDefined();
	});

	it("asks for no approval after a restore while there is nothing to approve", async () => {
		await plugins(({ answers }) => {
			answers.listPlugins = pluginList(plugin({ restored: true }));
		});
		expect(row("Gmail").textContent).toContain("Installed, not turned on.");
	});

	it("shows a provider without fixed hosts and a device without the admin right", async () => {
		await plugins(({ answers }) => {
			answers.status = without("admin");
			answers.listPlugins = pluginList(
				plugin({
					pluginId: "ai-messages-api",
					kind: "ai-provider",
					state: "available",
					egress: { profile: "messages-api-v1", hosts: [], access: [] },
					digests: { ...plugin().digests, send: null, surface: digest(13) },
					candidate: { versionId: id(41), version: "1.2.3" },
				}),
			);
		});
		const provider = row("Messages API");
		expect(fact("Hosts it may reach", provider)).toBe("Only the one its provider connection names");
		expect(fact("May do there", provider)).toBe("Send conversation text and read the answers");
		expect(fact("Send template SHA-256", provider)).toBe("None: it has no send template");
		expect(fact("Declared functions SHA-256", provider)).toBe(digest(13));
		expect(within(provider).queryByRole("button")).toBeNull();
		expect(provider.textContent).toContain("may change hub settings");
	});

	it("says when a channel may reach no host and do nothing", async () => {
		await plugins(({ answers }) => {
			answers.listPlugins = pluginList(
				plugin({ egress: { profile: "gmail-v1", hosts: [], access: [] } }),
			);
		});
		expect(fact("Hosts it may reach", row("Gmail"))).toBe("None");
		expect(fact("May do there", row("Gmail"))).toBe("Nothing");
	});
});

describe("security", () => {
	it("shows this device's rights and how the hub runs", async () => {
		open();
		await go("Security", /reported/);
		expect(
			[
				"Confirmed",
				"Device id",
				"Services it talks to",
				"Epoch",
				"How it runs",
				"Scheduled sends",
				"Sync",
			].map((term) => fact(term)),
		).toEqual([
			"Yes",
			THIS_DEVICE,
			"Real services",
			"4",
			"Inside this app, so it stops when the app quits",
			"Running",
			"On",
		]);
		expect(screen.queryByText("Test mode is on.")).toBeNull();
	});

	it("warns about test services, a stopped scheduler and paused sync", async () => {
		open(({ answers }) => {
			answers.status = { ...status, testUpstreams: true };
			answers.scheduling = { mode: "service", scheduler: "unavailable", syncPaused: true };
		});
		await go("Security", /reported/);
		const warning = screen.getByText("Test mode is on.").parentElement;
		expect(warning?.className).toBe("desktop-screens__test-mode");
		expect(
			["Services it talks to", "How it runs", "Scheduled sends", "Sync"].map((term) => fact(term)),
		).toEqual(["Test services", "As a service of its own", "Unavailable", "Paused"]);
	});

	it("still reports a device that waits for confirmation", async () => {
		open(({ answers }) => {
			answers.status = { ...status, confirmed: false, capabilities: [] };
		});
		await go("Security", /reported/);
		expect(["Confirmed", "May do now", "How it runs"].map((term) => fact(term))).toEqual([
			"No. It has no access until it is confirmed.",
			"Nothing",
			"Not reported",
		]);
	});
});

describe("audit log", () => {
	it("shows time, event, actor and ids in a table with headers", async () => {
		open(({ answers }) => {
			answers.pageAudit = auditPage([
				auditEvent(9, {
					actor: { kind: "agent", id: id(7) },
					refs: { device: id(2), outbox: id(3) },
				}),
				auditEvent(8, {
					action: "admin.plugin_install",
					actor: { kind: "hub", id: null },
					refs: {},
				}),
			]);
		});
		await go("Audit log", /Events on this page: 2/);
		const table = screen.getByRole("table", { name: "Newest first" });
		expect(
			within(table)
				.getAllByRole("columnheader")
				.map((each) => each.textContent),
		).toEqual(["Time", "Event", "Done by", "About"]);
		expect(
			within(table)
				.getAllByRole("rowheader")
				.map((each) => each.textContent),
		).toEqual(["pin.failed", "admin.plugin_install"]);
		const cells = within(table)
			.getAllByRole("cell")
			.map((each) => each.textContent?.trim());
		expect(cells).toEqual([
			utc(auditEvent(9).at),
			`Automation ${id(7)}`,
			`device ${id(2)}outbox ${id(3)}`,
			utc(auditEvent(8).at),
			"Hub",
			"",
		]);
	});

	it("handles an empty log", async () => {
		open(({ answers }) => {
			answers.pageAudit = auditPage([]);
		});
		await go("Audit log", /Events on this page: 0/);
		expect(screen.getByText("No events on this page.")).toBeDefined();
	});
});

describe("owner time zone", () => {
	const zone = (): HTMLSelectElement => screen.getByRole("combobox", { name: "Owner time zone" });
	const note = (): string | null | undefined =>
		zone().parentElement?.querySelector('[role="status"]')?.textContent;
	const savedZone = (): string | null | undefined => region().querySelector("strong")?.textContent;
	async function openZone(change?: (input: DesktopFixture) => void): Promise<DesktopFixture> {
		const input = open(change);
		fireEvent.click(button("Time zone"));
		await waitFor(() => expect(input.controller.getSnapshot().status).toBe("ready"));
		return input;
	}
	const sent = ({ bridge }: DesktopFixture): unknown[] =>
		bridge.calls.flatMap(({ call }) =>
			call.body === null ? [] : [JSON.parse(new TextDecoder().decode(call.body))],
		);

	it("saves a chosen zone and sends the other settings back unchanged", async () => {
		const input = await openZone(({ answers }) => {
			answers.putOwnerSettings = { ...settings, zone: "Europe/Paris" };
		});
		expect(zone().value).toBe("America/Chicago");
		expect(within(region()).getAllByRole("combobox")).toHaveLength(1);
		fireEvent.click(button("Save time zone"));
		expect(note()).toBe("Time zone saved.");
		expect(sent(input)).toEqual([]);
		fireEvent.change(zone(), { target: { value: "Europe/Paris" } });
		expect(note()).toBe("");
		button("Save time zone").focus();
		fireEvent.click(button("Save time zone"));
		expect(note()).toBe("Saving the time zone.");
		expect(disabled("Save time zone")).toBe("true");
		fireEvent.click(button("Save time zone"));
		await waitFor(() => expect(note()).toBe("Time zone saved."));
		expect(document.activeElement).toBe(button("Save time zone"));
		expect(savedZone()).toBe("Europe/Paris");
		expect(sent(input)).toEqual([{ ...settings, zone: "Europe/Paris" }]);
		input.answers.getOwnerSettings = { ...settings, zone: "Asia/Tokyo" };
		await refresh(input);
		expect(savedZone()).toBe("Asia/Tokyo");
		expect(note()).toBe("Time zone saved.");
	});

	it("keeps an unsaved choice through a refresh until another zone was saved", async () => {
		const input = await openZone();
		fireEvent.change(zone(), { target: { value: "Europe/Paris" } });
		await refresh(input);
		expect(zone().value).toBe("Europe/Paris");
		input.answers.getOwnerSettings = { ...settings, zone: "Asia/Tokyo" };
		await refresh(input);
		expect(zone().value).toBe("Asia/Tokyo");
		expect(sent(input)).toEqual([]);
	});

	it("does not guess what is saved after a failed save", async () => {
		const input = await openZone(({ answers }) => {
			answers.putOwnerSettings = 503;
		});
		fireEvent.change(zone(), { target: { value: "Europe/Paris" } });
		button("Save time zone").focus();
		fireEvent.click(button("Save time zone"));
		expect((await screen.findByRole("alert")).textContent).toMatch(/did not confirm/);
		expect(statusLine()).toBe("");
		expect(screen.queryByRole("combobox")).toBeNull();
		expect(document.activeElement).toBe(screen.getByRole("heading", { level: 2 }));
		fireEvent.click(button("Refresh"));
		await waitFor(() => expect(note()).toBe("The time zone was not saved."));
		expect(savedZone()).toBe("America/Chicago");
		expect(zone().value).toBe("Europe/Paris");
		expect(sent(input)).toHaveLength(1);
		input.answers.putOwnerSettings = { ...settings, zone: "Europe/Paris" };
		fireEvent.click(button("Save time zone"));
		await waitFor(() => expect(note()).toBe("Time zone saved."));
		expect(savedZone()).toBe("Europe/Paris");
	});

	it("finds out that a save without an answer worked", async () => {
		const input = await openZone();
		fireEvent.change(zone(), { target: { value: "Europe/Paris" } });
		fireEvent.click(button("Save time zone"));
		await screen.findByRole("alert");
		input.answers.getOwnerSettings = { ...settings, zone: "Europe/Paris" };
		fireEvent.click(button("Refresh"));
		await waitFor(() => expect(note()).toBe("Time zone saved."));
	});

	it("reports a failed save even when a live refresh was waiting behind it", async () => {
		const input = await openZone(({ answers }) => {
			answers.putOwnerSettings = 503;
		});
		const release = input.hold("putOwnerSettings");
		fireEvent.change(zone(), { target: { value: "Europe/Paris" } });
		fireEvent.click(button("Save time zone"));
		await waitFor(() => expect(sent(input)).toHaveLength(1));
		const refreshed = refresh(input);
		await waitFor(() => expect(input.asked().at(-1)).toBe("status"));
		release();
		await refreshed;
		expect(savedZone()).toBe("America/Chicago");
		expect(note()).toBe("The time zone was not saved.");
	});

	it("only shows the zone to a device that may not change it", async () => {
		await openZone(({ answers }) => {
			answers.status = without("admin");
		});
		expect(savedZone()).toBe("America/Chicago");
		expect(screen.queryByRole("combobox")).toBeNull();
		expect(region().textContent).toContain("may change hub settings");
	});

	it("offers a first zone when none is saved", async () => {
		const input = await openZone(({ answers }) => {
			answers.getOwnerSettings = 404;
			answers.putOwnerSettings = settings;
		});
		expect(statusLine()).toBe("The hub reported no saved time zone.");
		expect(region().textContent).toContain("No time zone is saved yet.");
		expect(zone().value).toBe("UTC");
		fireEvent.change(zone(), { target: { value: settings.zone } });
		fireEvent.click(button("Save time zone"));
		await waitFor(() => expect(note()).toBe("Time zone saved."));
		expect(statusLine()).toBe("The hub reported its time zone.");
		expect(sent(input)).toMatchObject([{ zone: "America/Chicago" }]);
	});

	it("never takes the zone it offers first for a saved one", async () => {
		await openZone(({ answers }) => {
			answers.getOwnerSettings = 404;
			answers.putOwnerSettings = 503;
		});
		fireEvent.click(button("Save time zone"));
		await screen.findByRole("alert");
		fireEvent.click(button("Refresh"));
		await waitFor(() => expect(note()).toBe("The time zone was not saved."));
		expect(zone().value).toBe("UTC");
		expect(region().textContent).toContain("No time zone is saved yet.");
	});

	it("offers the saved zone and UTC when the browser lists no zones", async () => {
		const known = Intl.supportedValuesOf;
		Intl.supportedValuesOf = () => {
			throw new RangeError("DYTEST");
		};
		try {
			await openZone();
			expect([...zone().options].map(({ value }) => value)).toEqual(["America/Chicago", "UTC"]);
		} finally {
			Intl.supportedValuesOf = known;
		}
	});
});
