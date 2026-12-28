import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPageController, type PageController } from "../../src/desktop/page-controller.ts";
import { screenOf } from "../../src/desktop/page-state.ts";
import { type FakeShell, fakeShell, shellState } from "./shell-fixture.ts";

let shell: FakeShell;
let controller: PageController;
const opened: PageController[] = [];
const shown = () => screenOf(controller.getSnapshot());
/** Lets every settled answer arrive. The two-second wait only passes when a test says so. */
const settle = () => vi.advanceTimersByTimeAsync(0);

function open(first = shellState()): void {
	shell = fakeShell(first);
	controller = createPageController(shell);
	opened.push(controller);
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
	for (const each of opened.splice(0)) each.close();
	vi.useRealTimers();
});

describe("asking the native app", () => {
	it("asks every two seconds until the state has settled", async () => {
		open(shellState({ hub: "starting" }));
		await settle();
		expect(shell.asked).toEqual(["state"]);
		await vi.advanceTimersByTimeAsync(1_999);
		expect(shell.asked).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(shell.asked).toHaveLength(2);
		shell.now = shellState({ hub: "ready", device: "confirmed" });
		await vi.advanceTimersByTimeAsync(2_000);
		expect(shown()).toBe("application");
		await vi.advanceTimersByTimeAsync(29_999);
		expect(shell.asked).toHaveLength(3);
	});

	it.each([
		["no choice", shellState({ mode: null, hub: "off" })],
		["a failure", shellState({ hub: "failed", code: "DATA_DIR_LOCKED" })],
		["the open application", shellState({ hub: "ready", device: "confirmed" })],
	])("leaves %s alone until the native app says that something changed", async (_name, state) => {
		open(state);
		await vi.advanceTimersByTimeAsync(29_999);
		expect(shell.asked).toEqual(["state"]);
		shell.now = shellState({ hub: "waiting" });
		shell.announce();
		await settle();
		expect(shown()).toBe("waiting");
	});

	it.each([
		["no choice", shellState({ mode: null, hub: "off" })],
		["a failure", shellState({ hub: "failed", code: "DATA_DIR_LOCKED" })],
		["the open application", shellState({ hub: "ready", device: "confirmed" })],
	])("still leaves %s after half a minute when nothing was announced", async (_name, state) => {
		open(state);
		await settle();
		shell.now = shellState({ hub: "waiting" });
		await vi.advanceTimersByTimeAsync(30_000);
		expect(shell.asked).toEqual(["state", "state"]);
		expect(shown()).toBe("waiting");
	});

	it("sees a change from before the native app announced any", async () => {
		shell = fakeShell(shellState({ mode: null, hub: "off" }));
		const { watch } = shell;
		let begin = (): void => {};
		shell.watch = (changed) => {
			begin = changed;
			return watch(changed);
		};
		controller = createPageController(shell);
		opened.push(controller);
		await settle();
		expect(shown()).toBe("choose");
		shell.now = shellState({ hub: "opening" });
		begin();
		await settle();
		expect(shown()).toBe("opening");
	});

	it("asks once more when a change is announced during a question", async () => {
		open(shellState({ hub: "starting" }));
		await settle();
		const early = shell.hold("state");
		await vi.advanceTimersByTimeAsync(2_000);
		shell.now = shellState({ hub: "ready", device: "unconfirmed" });
		shell.announce();
		shell.announce();
		expect(shell.asked).toHaveLength(2);
		early.resolve(shellState({ hub: "opening" }));
		await settle();
		expect(shell.asked).toHaveLength(3);
		expect(shown()).toBe("setup");
	});

	it("keeps asking when no answer comes and keeps what it knew", async () => {
		shell = fakeShell(shellState());
		shell.hold("state").reject(new Error("DYTEST private"));
		controller = createPageController(shell);
		opened.push(controller);
		await settle();
		expect(shown()).toBe("unreadable");
		await vi.advanceTimersByTimeAsync(2_000);
		expect(shown()).toBe("starting");
		shell.now = shellState({ hub: "ready", device: "confirmed" });
		await vi.advanceTimersByTimeAsync(2_000);
		shell.hold("state").reject(new Error("DYTEST private"));
		shell.announce();
		await settle();
		expect(shown()).toBe("application");
		await vi.advanceTimersByTimeAsync(2_000);
		expect(controller.getSnapshot().unanswered).toBe(false);
	});

	it("asks again when a question is never answered at all", async () => {
		shell = fakeShell(shellState());
		shell.hold("state");
		controller = createPageController(shell);
		opened.push(controller);
		await vi.advanceTimersByTimeAsync(14_999);
		expect(shown()).toBe("reading");
		await vi.advanceTimersByTimeAsync(1);
		expect(shown()).toBe("unreadable");
		await vi.advanceTimersByTimeAsync(2_000);
		expect(shown()).toBe("starting");
	});
});

describe("commands", () => {
	it("sends one command for a double click and shows its answer", async () => {
		open(shellState({ hub: "failed", code: "DATA_DIR_LOCKED" }));
		await settle();
		const answer = shell.hold("retry");
		controller.run("retry");
		controller.run("retry");
		controller.run("forget");
		expect(shell.asked).toEqual(["state", "retry"]);
		expect(controller.getSnapshot().running?.command).toBe("retry");
		answer.resolve(shellState({ hub: "starting" }));
		await settle();
		expect(shown()).toBe("starting");
		expect(controller.getSnapshot().running).toBeNull();
	});

	it("drops a question's answer that a later command has overtaken", async () => {
		open(shellState({ hub: "waiting" }));
		await settle();
		const late = shell.hold("state");
		await vi.advanceTimersByTimeAsync(2_000);
		shell.now = shellState({ mode: "connect", hub: "off" });
		await controller.selectMode("connect");
		expect(shown()).toBe("pairing");
		late.resolve(shellState({ hub: "failed", code: "HUB_LOCKED" }));
		await settle();
		expect(shown()).toBe("pairing");
	});

	it("asks again when something newer was read while a command ran", async () => {
		open(shellState({ hub: "ready" }));
		await settle();
		const slow = shell.hold("openSetup");
		controller.run("openSetup");
		shell.now = shellState({ hub: "waiting" });
		shell.announce();
		await settle();
		expect(shown()).toBe("waiting");
		shell.now = shellState({ hub: "opening" });
		slow.resolve(shellState({ hub: "ready" }));
		await settle();
		expect(shown()).toBe("opening");
		expect(shell.asked).toEqual(["state", "openSetup", "state", "state"]);
	});

	it("keeps the code of a refusal, reads the state again and allows another try", async () => {
		open(shellState({ hub: "ready" }));
		await settle();
		shell.refuse("openSetup", "SHELL_FORBIDDEN");
		controller.run("openSetup");
		await settle();
		expect(controller.getSnapshot().outcome).toEqual({
			command: "openSetup",
			refusal: "SHELL_FORBIDDEN",
		});
		expect(shell.asked).toEqual(["state", "openSetup", "state"]);
		controller.run("openSetup");
		await settle();
		expect(controller.getSnapshot().outcome).toEqual({ command: "openSetup", refusal: null });
	});

	it("gives up a command that is never answered, ignores its late answer and allows another", async () => {
		open(shellState({ hub: "failed", code: "DATA_DIR_LOCKED" }));
		await settle();
		const never = shell.hold("retry");
		controller.run("retry");
		await vi.advanceTimersByTimeAsync(14_999);
		expect(controller.getSnapshot().running?.command).toBe("retry");
		await vi.advanceTimersByTimeAsync(1);
		expect(controller.getSnapshot()).toMatchObject({
			running: null,
			outcome: { command: "retry", refusal: "SHELL_TIMED_OUT" },
		});
		never.resolve(shellState({ hub: "starting" }));
		await settle();
		expect(shown()).toBe("failed");
		shell.now = shellState({ hub: "opening" });
		controller.run("retry");
		await settle();
		expect(shown()).toBe("opening");
	});

	it("shows no text of an error that isn't the native app's", async () => {
		open(shellState({ hub: "failed" }));
		await settle();
		shell.hold("retry").reject(new Error("DYTEST private"));
		controller.run("retry");
		await settle();
		expect(controller.getSnapshot().outcome?.refusal).toBe("SHELL_UNAVAILABLE");
	});
});

describe("after close", () => {
	it("asks nothing, sends nothing and changes nothing", async () => {
		open(shellState({ hub: "starting" }));
		await settle();
		const reading = shell.hold("state");
		await vi.advanceTimersByTimeAsync(2_000);
		const command = shell.hold("retry");
		controller.run("retry");
		const before = shell.asked.length;
		const notify = vi.fn();
		controller.subscribe(notify);
		controller.close();
		controller.close();
		const last = controller.getSnapshot();
		await settle();
		expect(vi.getTimerCount()).toBe(0);
		notify.mockClear();
		reading.resolve(shellState({ hub: "ready" }));
		command.resolve(shellState({ hub: "ready" }));
		shell.announce();
		controller.refresh();
		controller.run("retry");
		controller.chooseAgain();
		await expect(controller.selectMode("hub")).rejects.toMatchObject({ code: "SHELL_BUSY" });
		await vi.advanceTimersByTimeAsync(60_000);
		expect(shell.asked).toHaveLength(before);
		expect(controller.getSnapshot()).toBe(last);
		expect(notify).not.toHaveBeenCalled();
		expect(shell.watching).toBe(0);
	});
});
