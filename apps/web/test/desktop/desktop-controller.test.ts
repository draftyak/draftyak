// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type DesktopController,
	DesktopRefreshError,
	type DesktopSnapshot,
} from "../../src/desktop/desktop-controller.ts";
import type { DesktopScreen } from "../../src/desktop/desktop-view.ts";
import { addAiMode, publishAiModes } from "../../src/features/ai-mode-store.ts";
import { createEventSession } from "../../src/platform/event-session.ts";
import {
	auditEvent,
	auditPage,
	closeDesktopFixtures,
	type DesktopFixture,
	desktopFixture,
	device,
	devicePage,
	id,
	plugin,
	pluginList,
	reply,
	scheduling,
	settings,
	status,
	without,
} from "./desktop-fixtures.ts";

/** Who still listens to how far the app's optional module is. */
const listening = vi.hoisted(() => new Set<object>());
vi.mock(import("../../src/platform/snapshot-store.ts"), async (original) => {
	const real = await original();
	return {
		...real,
		createSnapshotStore(initial) {
			const store = real.createSnapshotStore(initial);
			return {
				...store,
				subscribe(listener) {
					const stop = store.subscribe(listener);
					const entry = { listener };
					listening.add(entry);
					return () => {
						listening.delete(entry);
						stop();
					};
				},
			};
		},
	};
});

interface Fixture extends DesktopFixture {
	readonly history: DesktopSnapshot[];
}
function fixture(): Fixture {
	const input = desktopFixture();
	const history: DesktopSnapshot[] = [];
	input.controller.subscribe(() => history.push(input.controller.getSnapshot()));
	return { ...input, history };
}
async function until(controller: DesktopController, wanted: DesktopSnapshot["status"]) {
	await vi.waitFor(() => expect(controller.getSnapshot().status).toBe(wanted));
	return controller.getSnapshot();
}
async function shown(input: Fixture, screen: DesktopScreen): Promise<DesktopSnapshot> {
	input.controller.show(screen);
	return until(input.controller, "ready");
}
async function flush(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 5));
}

afterEach(async () => {
	vi.useRealTimers();
	await closeDesktopFixtures();
});

describe("reading a desktop screen", () => {
	it.each<[DesktopScreen, string, unknown]>([
		["devices", "pageDevices", { page: devicePage([device(1), device(2)]) }],
		["plugins", "listPlugins", { list: pluginList(plugin()) }],
		["security", "scheduling", { scheduling }],
		["audit", "pageAudit", { page: auditPage([auditEvent(9)]) }],
	])("asks what this device may do before it reads %s", async (screen, operation, view) => {
		const input = fixture();
		expect(input.controller.getSnapshot()).toMatchObject({ status: "hidden", view: null });
		expect(input.bridge.calls).toEqual([]);
		const ready = await shown(input, screen);
		expect(input.asked()).toEqual(["status", operation]);
		expect(ready).toMatchObject({ screen, access: status, view: { screen, ...(view as object) } });
		expect(input.history.map((each) => [each.status, each.access !== null])).toEqual([
			["loading", false],
			["loading", true],
			["ready", true],
		]);
	});

	it("shows an unconfirmed device its security status and nothing else", async () => {
		const input = fixture();
		input.answers.status = { ...status, confirmed: false, capabilities: [] };
		expect(await shown(input, "security")).toMatchObject({
			access: { confirmed: false },
			view: { scheduling: null },
		});
		expect(input.asked()).toEqual(["status"]);
		for (const screen of ["devices", "plugins", "audit", "settings"] as const) {
			input.controller.show(screen);
			expect(await until(input.controller, "failed")).toMatchObject({
				failure: "NOT_CONFIRMED",
				view: null,
			});
			expect(input.asked()).toEqual(["status"]);
		}
	});

	it("does not read for a device that lost its read right", async () => {
		const input = fixture();
		input.answers.status = without("read");
		input.controller.show("audit");
		expect(await until(input.controller, "failed")).toMatchObject({ failure: "FORBIDDEN" });
		expect(input.asked()).toEqual(["status"]);
	});

	it("keeps the security status when the hub does not report its scheduler", async () => {
		const input = fixture();
		input.answers.scheduling = 404;
		expect(await shown(input, "security")).toMatchObject({
			access: status,
			view: { scheduling: null },
		});
	});

	it.each([
		["a route the hub does not have", 404, "NOT_PROVIDED"],
		["a refusal", 403, "FORBIDDEN"],
		["a hub that is not ready", 503, "UNAVAILABLE"],
		["no answer", undefined, "UNAVAILABLE"],
		["an answer outside its contract", { plugins: [{ id: id(1) }] }, "INVALID_DATA"],
	])("fails closed on %s and recovers on request", async (_name, answer, failure) => {
		const input = fixture();
		input.answers.listPlugins = answer;
		input.controller.show("plugins");
		const failed = await until(input.controller, "failed");
		expect(failed).toMatchObject({ failure, view: null, access: status });
		input.answers.listPlugins = pluginList(plugin());
		failed.reload();
		expect(await until(input.controller, "ready")).toMatchObject({ failure: null });
	});

	it("forgets this device's rights when the hub stops answering", async () => {
		const input = fixture();
		const ready = await shown(input, "devices");
		input.answers.status = undefined;
		ready.reload();
		expect(await until(input.controller, "failed")).toMatchObject({
			access: null,
			view: null,
			failure: "UNAVAILABLE",
		});
	});

	it("refuses a device list from another epoch than the rights it was read under", async () => {
		const input = fixture();
		input.answers.pageDevices = { ...devicePage([]), epoch: 5 };
		input.controller.show("devices");
		expect(await until(input.controller, "failed")).toMatchObject({ failure: "UNAVAILABLE" });
	});

	it("shows only the newest screen, after the replaced read has ended", async () => {
		const input = fixture();
		const release = input.hold("pageDevices");
		input.controller.show("devices");
		await vi.waitFor(() => expect(input.bridge.calls).toHaveLength(2));
		input.controller.show("audit");
		input.controller.show("plugins");
		await flush();
		expect(input.bridge.calls[1]?.signal.aborted).toBe(true);
		expect(input.asked()).toEqual(["status", "pageDevices"]);
		release();
		expect(await until(input.controller, "ready")).toMatchObject({ screen: "plugins" });
		expect(input.asked()).toEqual(["status", "listPlugins"]);
		expect(input.history.some(({ view }) => view?.screen === "devices")).toBe(false);
	});

	it("drops everything when hidden and reads again when shown", async () => {
		const input = fixture();
		await shown(input, "audit");
		input.controller.hide();
		expect(input.controller.getSnapshot()).toMatchObject({
			status: "hidden",
			access: null,
			view: null,
		});
		input.asked();
		input.controller.show();
		expect(await until(input.controller, "ready")).toMatchObject({ screen: "audit" });
		expect(input.asked()).toEqual(["status", "pageAudit"]);
	});
});

describe("the plugins while the app's optional module loads", () => {
	const added = plugin({
		id: id(50),
		pluginId: "dytest-ai",
		kind: "ai-provider",
		dataClasses: ["gmail.content"],
		egress: { profile: "responses-plan-v1", hosts: [], access: [] },
	});
	afterEach(() => publishAiModes({ added: [], module: "none" }));

	async function waiting(): Promise<Fixture> {
		const input = fixture();
		input.answers.listPlugins = pluginList(plugin(), added);
		publishAiModes({ module: "loading" });
		input.controller.show("plugins");
		await vi.waitFor(() => expect(input.controller.getSnapshot().access).toEqual(status));
		await flush();
		expect(input.asked()).toEqual(["status"]);
		expect(listening.size).toBe(1);
		expect(input.controller.getSnapshot()).toMatchObject({ status: "loading", view: null });
		return input;
	}

	it("are asked for once it has loaded, with the plugin it brought", async () => {
		const input = await waiting();
		const slot = { mode: "dytest-mode", component: () => null };
		addAiMode({
			provider: slot,
			billing: { ...slot, label: "DYTEST" },
			plugin: { id: added.pluginId, label: "DYTEST plan", profiles: ["responses-plan-v1"] },
		});
		await flush();
		expect(input.asked()).toEqual([]);
		publishAiModes({ module: "loaded" });
		const { view } = await until(input.controller, "ready");
		expect(view).toEqual({ screen: "plugins", list: pluginList(plugin(), added) });
		expect(input.asked()).toEqual(["listPlugins"]);
		expect(listening.size).toBe(0);
	});

	it("are shown without its own one when it can't load", async () => {
		const input = await waiting();
		publishAiModes({ module: "failed" });
		const { view } = await until(input.controller, "ready");
		expect(view).toEqual({ screen: "plugins", list: pluginList(plugin()) });
		expect(input.asked()).toEqual(["listPlugins"]);
		expect(listening.size).toBe(0);
	});

	it("are not asked for once another screen, hiding or closing ends the wait", async () => {
		const input = await waiting();
		await shown(input, "audit");
		expect(input.asked()).toEqual(["status", "pageAudit"]);
		expect(listening.size).toBe(0);
		for (const end of [input.controller.hide, input.controller.close]) {
			input.controller.show("plugins");
			await vi.waitFor(() => expect(listening.size).toBe(1));
			await end();
			await vi.waitFor(() => expect(listening.size).toBe(0));
			expect(input.asked()).toEqual(["status"]);
		}
		publishAiModes({ module: "loaded" });
		await flush();
		expect(input.asked()).toEqual([]);
	});

	it("are not asked for once the refresh that waits is aborted", async () => {
		const input = await waiting();
		const session = new AbortController();
		const refresh = input.controller.refetch(session.signal);
		await flush();
		expect(input.asked()).toEqual(["status"]);
		expect(listening.size).toBe(1);
		session.abort();
		await expect(refresh).rejects.toBeInstanceOf(DesktopRefreshError);
		expect(input.controller.getSnapshot()).toMatchObject({
			status: "failed",
			failure: "UNAVAILABLE",
			view: null,
		});
		expect(input.asked()).toEqual([]);
		expect(listening.size).toBe(0);
	});
});

describe("paging", () => {
	it("moves by the last id shown and rechecks rights on every page", async () => {
		const input = fixture();
		const first = devicePage([device(1), device(2)], id(2));
		const last = devicePage([device(3)]);
		const answer = input.bridge.answer;
		input.bridge.answer = (call, signal) =>
			call.operation === "pageDevices"
				? reply(call.id === null ? first : last)
				: answer(call, signal);
		const one = await shown(input, "devices");
		expect(one).toMatchObject({ pageNumber: 1, canPrevious: false, canNext: true });
		one.previousPage();
		one.nextPage();
		one.nextPage();
		const two = await until(input.controller, "ready");
		expect(two).toMatchObject({
			pageNumber: 2,
			canPrevious: true,
			canNext: false,
			view: { page: last },
		});
		expect(input.asked()).toEqual(["status", "pageDevices", "status", "pageDevices"]);
		expect(input.bridge.calls.at(-1)?.call.id).toBe(id(2));
		one.nextPage();
		two.nextPage();
		two.previousPage();
		expect(await until(input.controller, "ready")).toMatchObject({ pageNumber: 1 });
		expect(input.asked()).toEqual(["status", "pageDevices"]);
		expect(input.bridge.calls.at(-1)?.call.id).toBeNull();
	});

	it("drops the page and its position as soon as the rights behind them change", async () => {
		const input = fixture();
		input.answers.pageAudit = auditPage([auditEvent(9)], id(9));
		(await shown(input, "audit")).nextPage();
		const second = await until(input.controller, "ready");
		expect(second.pageNumber).toBe(2);
		input.answers.status = without("admin");
		const release = input.hold("pageAudit");
		second.reload();
		expect(input.controller.getSnapshot().view).not.toBeNull();
		await vi.waitFor(() => expect(input.controller.getSnapshot().view).toBeNull());
		expect(input.controller.getSnapshot()).toMatchObject({
			status: "loading",
			access: without("admin"),
		});
		release();
		expect(await until(input.controller, "ready")).toMatchObject({ pageNumber: 1 });
		expect(input.bridge.calls.at(-1)?.call.id).toBeNull();
	});

	it("stops after one hundred pages", async () => {
		const input = fixture();
		const answer = input.bridge.answer;
		input.bridge.answer = (call, signal) => {
			if (call.operation !== "pageAudit") return answer(call, signal);
			const next = Number(call.id ?? 900) - 1;
			return reply(auditPage([auditEvent(next)], id(next)));
		};
		let page = await shown(input, "audit");
		while (page.canNext) {
			page.nextPage();
			page = await until(input.controller, "ready");
		}
		expect(page).toMatchObject({ pageNumber: 100, limitReached: true, canPrevious: true });
	});
});

describe("live refresh", () => {
	const signal = (): AbortSignal => new AbortController().signal;

	it("rereads the shown page without a loading state while the rights stay the same", async () => {
		const input = fixture();
		await shown(input, "plugins");
		input.asked();
		input.history.length = 0;
		input.answers.listPlugins = pluginList(plugin({ state: "disabled" }));
		await input.controller.refetch(signal());
		expect(input.asked()).toEqual(["status", "listPlugins"]);
		expect(input.history.map((each) => each.status)).toEqual(["ready"]);
		expect(input.controller.getSnapshot()).toMatchObject({
			view: { list: { plugins: [{ state: "disabled" }] } },
		});
	});

	it("has nothing to read while no screen is shown", async () => {
		const input = fixture();
		await input.controller.refetch(signal());
		expect(input.bridge.calls).toEqual([]);
	});

	it("rejects a failed or aborted refresh and leaves no unchecked data behind", async () => {
		const input = fixture();
		await shown(input, "plugins");
		input.answers.listPlugins = 503;
		await expect(input.controller.refetch(signal())).rejects.toBeInstanceOf(DesktopRefreshError);
		expect(input.controller.getSnapshot()).toMatchObject({ status: "failed", view: null });
		input.answers.listPlugins = pluginList(plugin());
		await input.controller.refetch(signal());
		const release = input.hold("listPlugins");
		const session = new AbortController();
		const refresh = input.controller.refetch(session.signal);
		await flush();
		session.abort();
		release();
		await expect(refresh).rejects.toBeInstanceOf(DesktopRefreshError);
		expect(input.controller.getSnapshot()).toMatchObject({
			status: "failed",
			failure: "UNAVAILABLE",
			view: null,
		});
		await expect(input.controller.refetch(session.signal)).rejects.toBeInstanceOf(
			DesktopRefreshError,
		);
	});

	it("never takes an aborted scheduler read for a hub without a scheduler", async () => {
		const input = fixture();
		await shown(input, "security");
		const release = input.hold("scheduling");
		const session = new AbortController();
		const refresh = input.controller.refetch(session.signal);
		await flush();
		session.abort();
		release();
		await expect(refresh).rejects.toBeInstanceOf(DesktopRefreshError);
		expect(input.controller.getSnapshot()).toMatchObject({
			status: "failed",
			failure: "UNAVAILABLE",
			view: null,
		});
	});

	it("follows the read that replaces it, which its own abort does not touch", async () => {
		const input = fixture();
		await shown(input, "plugins");
		const release = input.hold("listPlugins");
		const session = new AbortController();
		const refresh = input.controller.refetch(session.signal);
		await flush();
		input.controller.show("audit");
		release();
		await refresh;
		expect(input.controller.getSnapshot()).toMatchObject({ status: "ready", screen: "audit" });
		session.abort();
		expect(input.controller.getSnapshot().status).toBe("ready");
	});

	it("rechecks the rights after the event stream reconnects", async () => {
		const input = fixture();
		await shown(input, "devices");
		vi.useFakeTimers();
		const session = createEventSession({
			platform: input.platform,
			refetch: input.controller.refetch,
		});
		session.start();
		input.bridge.streams[0]?.send({ type: "ready", cursor: "1" });
		await vi.advanceTimersByTimeAsync(0);
		input.asked();
		input.bridge.streams[0]?.end();
		await vi.advanceTimersByTimeAsync(0);
		expect(input.asked()).toEqual([]);
		input.answers.status = { ...status, confirmed: false, capabilities: [], epoch: 5 };
		await vi.advanceTimersByTimeAsync(250);
		input.bridge.streams[1]?.send({ type: "ready", cursor: "2" });
		await vi.advanceTimersByTimeAsync(0);
		expect(input.asked()).toEqual(["status"]);
		expect(input.controller.getSnapshot()).toMatchObject({
			status: "failed",
			failure: "NOT_CONFIRMED",
			view: null,
		});
		await session.close();
	});
});

describe("opening a review from a row", () => {
	const pending = device(3, { capabilities: [], confirmedEpoch: null, keyClass: null });
	const upgrade = plugin({ candidate: { versionId: id(42), version: "1.3.0" } });

	it("rechecks the rights, then names the row by id", async () => {
		const input = fixture();
		input.answers.pageDevices = devicePage([device(1), pending]);
		const devices = await shown(input, "devices");
		input.asked();
		devices.openReview(pending.id);
		const request = { kind: "pair-confirm", ids: [pending.id], preset: "desktop" };
		expect(input.controller.getSnapshot().review).toEqual({
			rowId: pending.id,
			request,
			status: "checking",
		});
		await vi.waitFor(() => expect(input.controller.getSnapshot().review?.status).toBe("opened"));
		expect(input.asked()).toEqual(["status"]);
		input.answers.listPlugins = pluginList(upgrade);
		(await shown(input, "plugins")).openReview(upgrade.id);
		await vi.waitFor(() => expect(input.bridge.reviews).toHaveLength(2));
		expect(input.bridge.reviews).toEqual([
			request,
			{ kind: "plugin.upgrade", ids: [upgrade.id, id(42)] },
		]);
	});

	it("offers nothing for a confirmed, revoked or unknown row", async () => {
		const input = fixture();
		const revoked = device(4, { capabilities: [], revoked: true });
		input.answers.pageDevices = devicePage([device(1), revoked]);
		const devices = await shown(input, "devices");
		for (const row of [id(1), revoked.id, id(99)]) devices.openReview(row);
		(await shown(input, "plugins")).openReview(plugin().id);
		await flush();
		expect(input.bridge.reviews).toEqual([]);
	});

	it.each([
		["a device without every right it would grant", "draft", "devices"],
		["a plugin without the admin right", "admin", "plugins"],
	] as const)("does not ask for %s", async (_name, lost, screen) => {
		const input = fixture();
		input.answers.status = without(lost);
		input.answers.pageDevices = devicePage([pending]);
		input.answers.listPlugins = pluginList(upgrade);
		const view = await shown(input, screen);
		input.asked();
		view.openReview(screen === "devices" ? pending.id : upgrade.id);
		await flush();
		expect(input.asked()).toEqual([]);
		expect(input.bridge.reviews).toEqual([]);
	});

	it("opens nothing when the rights changed since the row was shown, and rereads it", async () => {
		const input = fixture();
		input.answers.listPlugins = pluginList(upgrade);
		const view = await shown(input, "plugins");
		input.answers.status = { ...status, epoch: 5 };
		input.asked();
		view.openReview(upgrade.id);
		await vi.waitFor(() => expect(input.controller.getSnapshot().review?.status).toBe("STALE"));
		await vi.waitFor(() => expect(input.controller.getSnapshot().access?.epoch).toBe(5));
		expect(await until(input.controller, "ready")).toMatchObject({
			review: { rowId: upgrade.id, status: "STALE" },
		});
		expect(input.asked()).toEqual(["status", "status", "listPlugins"]);
		expect(input.bridge.reviews).toEqual([]);
	});

	it("opens nothing when a live refresh changed the row during the check", async () => {
		const input = fixture();
		input.answers.listPlugins = pluginList(upgrade);
		const view = await shown(input, "plugins");
		const answer = input.bridge.answer;
		const checked = Promise.withResolvers<void>();
		let first = true;
		input.bridge.answer = async (call, at) => {
			if (first && call.operation === "status") {
				first = false;
				await checked.promise;
			}
			return answer(call, at);
		};
		view.openReview(upgrade.id);
		input.answers.listPlugins = pluginList(
			plugin({ candidate: { versionId: id(43), version: "1.4.0" } }),
		);
		await input.controller.refetch(new AbortController().signal);
		checked.resolve();
		await vi.waitFor(() => expect(input.controller.getSnapshot().review?.status).toBe("STALE"));
		expect(input.bridge.reviews).toEqual([]);
	});

	it("runs one review at a time and stops it when the screen changes", async () => {
		const input = fixture();
		input.answers.pageDevices = devicePage([pending, device(5, { ...pending, id: id(5) })]);
		const view = await shown(input, "devices");
		const answered = Promise.withResolvers<string>();
		input.bridge.review = () => answered.promise;
		input.answers.listPlugins = pluginList(upgrade);
		view.openReview(pending.id);
		input.controller.getSnapshot().openReview(id(5));
		await vi.waitFor(() => expect(input.bridge.reviews).toHaveLength(1));
		input.controller.getSnapshot().reload();
		const reloaded = await until(input.controller, "ready");
		expect(reloaded.review).toMatchObject({ rowId: pending.id, status: "checking" });
		reloaded.openReview(id(5));
		(await shown(input, "plugins")).openReview(upgrade.id);
		await flush();
		expect(input.controller.getSnapshot().review?.status).toBe("checking");
		expect(input.bridge.reviews).toHaveLength(1);
		answered.resolve("opened");
		await vi.waitFor(() => expect(input.controller.getSnapshot().review?.status).toBe("opened"));
		expect(input.bridge.reviews.map(({ kind }) => kind)).toEqual([
			"pair-confirm",
			"plugin.upgrade",
		]);
	});

	it("never opens a review that its screen left before its turn", async () => {
		const input = fixture();
		input.answers.pageDevices = devicePage([pending]);
		input.answers.listPlugins = pluginList(upgrade);
		const answered = Promise.withResolvers<string>();
		input.bridge.review = () => answered.promise;
		(await shown(input, "devices")).openReview(pending.id);
		await vi.waitFor(() => expect(input.bridge.reviews).toHaveLength(1));
		(await shown(input, "plugins")).openReview(upgrade.id);
		await shown(input, "audit");
		answered.resolve("opened");
		await flush();
		expect(input.controller.getSnapshot().review).toBeNull();
		expect(input.bridge.reviews).toHaveLength(1);
	});

	it("rereads what this device may do when the trusted side refuses a review", async () => {
		const input = fixture();
		input.answers.listPlugins = pluginList(upgrade);
		input.bridge.review = () => "POLICY_DENIED";
		const view = await shown(input, "plugins");
		input.asked();
		view.openReview(upgrade.id);
		await vi.waitFor(() => expect(input.bridge.calls).toHaveLength(5));
		expect(input.asked()).toEqual(["status", "status", "listPlugins"]);
		expect((await until(input.controller, "ready")).review?.status).toBe("FORBIDDEN");
	});

	it("stops and joins a review that is still opening when it closes", async () => {
		const input = fixture();
		input.answers.pageDevices = devicePage([pending]);
		const answered = Promise.withResolvers<string>();
		let signal: AbortSignal | undefined;
		input.bridge.review = (_review, active) => {
			signal = active;
			return answered.promise;
		};
		(await shown(input, "devices")).openReview(pending.id);
		await vi.waitFor(() => expect(input.bridge.reviews).toHaveLength(1));
		let joined = false;
		const closing = input.controller.close().then(() => {
			joined = true;
		});
		await flush();
		expect(signal?.aborted).toBe(true);
		expect(joined).toBe(false);
		answered.resolve("opened");
		await closing;
		expect(input.controller.getSnapshot()).toMatchObject({ status: "closed", review: null });
	});

	it("reports a window that did not open", async () => {
		const input = fixture();
		input.answers.listPlugins = pluginList(upgrade);
		input.bridge.review = () => Promise.reject(new Error("DYTEST-private-window"));
		(await shown(input, "plugins")).openReview(upgrade.id);
		await vi.waitFor(() =>
			expect(input.controller.getSnapshot().review?.status).toBe("UNAVAILABLE"),
		);
		expect(JSON.stringify(input.controller.getSnapshot())).not.toContain("DYTEST-private");
	});
});

describe("owner settings on the desktop", () => {
	function editor(input: Fixture) {
		const { view } = input.controller.getSnapshot();
		if (view?.screen !== "settings" || view.settings.status !== "ready")
			throw new Error("DYTEST expected editable settings");
		return view.settings;
	}

	it("rechecks the rights before a save and shows the saved value", async () => {
		const input = fixture();
		const saved = { ...settings, zone: "Europe/Paris" };
		input.answers.putOwnerSettings = saved;
		await shown(input, "settings");
		expect(input.asked()).toEqual(["status", "getOwnerSettings"]);
		editor(input).editor.onEdit(saved);
		await vi.waitFor(() => expect(editor(input).editor.value).toEqual(saved));
		expect(input.asked()).toEqual(["status", "putOwnerSettings"]);
	});

	it("saves nothing for a device that never had the admin right", async () => {
		const input = fixture();
		input.answers.status = without("admin");
		await shown(input, "settings");
		input.asked();
		editor(input).editor.onEdit({ ...settings, zone: "Europe/Paris" });
		await vi.waitFor(() =>
			expect(input.controller.getSnapshot().view).toMatchObject({ settings: { status: "error" } }),
		);
		expect(input.asked()).toEqual(["status"]);
	});

	it.each([
		["the admin right is gone", without("admin")],
		["the epoch moved", { ...status, epoch: 5 }],
		["the hub does not answer", undefined],
	])("saves nothing when %s", async (_name, next) => {
		const input = fixture();
		await shown(input, "settings");
		input.asked();
		input.answers.status = next;
		editor(input).editor.onEdit({ ...settings, zone: "Europe/Paris" });
		await vi.waitFor(() =>
			expect(input.controller.getSnapshot().view).toMatchObject({ settings: { status: "error" } }),
		);
		expect(input.asked()).toEqual(["status"]);
	});
});

describe("ending the desktop controller", () => {
	it("joins its reads, reports closed once and refuses later work", async () => {
		const input = fixture();
		const release = input.hold("pageDevices");
		input.controller.show("devices");
		await vi.waitFor(() => expect(input.bridge.calls).toHaveLength(2));
		const closing = input.controller.close();
		expect(input.controller.close()).toBe(closing);
		expect(input.bridge.calls[1]?.signal.aborted).toBe(true);
		let joined = false;
		void closing.then(() => {
			joined = true;
		});
		await flush();
		expect(joined).toBe(false);
		release();
		await closing;
		const last = input.controller.getSnapshot();
		expect(last).toMatchObject({ status: "closed", access: null, view: null });
		expect(input.history.at(-1)).toBe(last);
		input.asked();
		last.reload();
		input.controller.show("audit");
		await expect(input.controller.refetch(new AbortController().signal)).rejects.toBeInstanceOf(
			DesktopRefreshError,
		);
		await flush();
		expect(input.asked()).toEqual([]);
		expect(input.controller.getSnapshot()).toBe(last);
	});

	it("survives observers that throw or close it", async () => {
		const input = fixture();
		input.controller.subscribe(() => {
			throw new Error("DYTEST observer");
		});
		input.controller.subscribe(() => Promise.reject(new Error("DYTEST observer")) as never);
		await shown(input, "plugins");
		let closing: Promise<void> | undefined;
		input.controller.subscribe(() => {
			closing ??= input.controller.close();
		});
		input.controller.show("audit");
		await closing;
		expect(input.controller.getSnapshot().status).toBe("closed");
	});
});
