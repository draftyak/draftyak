// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
	createSchedulingNoticeController,
	type SchedulingNoticePort,
	type SchedulingNoticeSnapshot,
} from "../../src/desktop-scheduling/notice-controller.ts";

type Notice = Awaited<ReturnType<SchedulingNoticePort["getSchedulingNotice"]>>;

function harness() {
	const answers: PromiseWithResolvers<Notice>[] = [];
	const answer = () => {
		const next = Promise.withResolvers<Notice>();
		answers.push(next);
		return next.promise;
	};
	const port = {
		getSchedulingNotice: vi.fn<SchedulingNoticePort["getSchedulingNotice"]>(answer),
		acknowledgeSchedulingNotice: vi.fn<SchedulingNoticePort["acknowledgeSchedulingNotice"]>(answer),
	};
	const controller = createSchedulingNoticeController(port);
	const seen: SchedulingNoticeSnapshot[] = [];
	controller.subscribe(() => seen.push(controller.getSnapshot()));
	return { answers, port, controller, seen };
}

const unread = { status: "unread", saving: false, failed: false };

describe("the scheduling notice controller", () => {
	it("asks the hub, saves one acknowledgement and asks no more", async () => {
		const { answers, port, controller, seen } = harness();
		const loaded = controller.load();
		void controller.load();
		await vi.waitFor(() => expect(answers).toHaveLength(1));
		answers[0]?.resolve({ acknowledgedAt: null });
		await loaded;
		expect(controller.getSnapshot()).toEqual(unread);
		const saved = controller.acknowledge();
		void controller.acknowledge();
		expect(controller.getSnapshot()).toEqual({ status: "unread", saving: true, failed: false });
		await vi.waitFor(() => expect(answers).toHaveLength(2));
		answers[1]?.resolve({ acknowledgedAt: 5 });
		await saved;
		expect(controller.getSnapshot()).toEqual({ status: "acknowledged" });
		await controller.acknowledge();
		expect(port.getSchedulingNotice).toHaveBeenCalledOnce();
		expect(port.acknowledgeSchedulingNotice).toHaveBeenCalledOnce();
		expect(seen.map(({ status }) => status)).toEqual([
			"loading",
			"unread",
			"unread",
			"acknowledged",
		]);
	});

	it("never counts a failed or empty answer as an acknowledgement", async () => {
		const { answers, controller } = harness();
		const failed = controller.load();
		await vi.waitFor(() => expect(answers).toHaveLength(1));
		answers[0]?.reject(new Error("DYTEST offline"));
		await failed;
		expect(controller.getSnapshot()).toEqual({ status: "unavailable" });
		await controller.acknowledge();
		expect(answers).toHaveLength(1);

		const loaded = controller.load();
		await vi.waitFor(() => expect(answers).toHaveLength(2));
		answers[1]?.resolve({ acknowledgedAt: null });
		await loaded;
		for (const [index, settle] of [
			[2, () => answers[2]?.reject(new Error("DYTEST offline"))],
			[3, () => answers[3]?.resolve({ acknowledgedAt: null })],
		] as const) {
			const saved = controller.acknowledge();
			await vi.waitFor(() => expect(answers).toHaveLength(index + 1));
			settle();
			await saved;
			expect(controller.getSnapshot()).toEqual({ ...unread, failed: index === 2 });
		}
	});

	it("aborts and joins its request when it is closed", async () => {
		const { answers, port, controller, seen } = harness();
		void controller.load();
		await vi.waitFor(() => expect(answers).toHaveLength(1));
		const signal = port.getSchedulingNotice.mock.calls[0]?.[0]?.signal;
		let closed = false;
		const closing = controller.close().then(() => {
			closed = true;
		});
		expect(signal?.aborted).toBe(true);
		await Promise.resolve();
		expect(closed).toBe(false);
		answers[0]?.resolve({ acknowledgedAt: 5 });
		await closing;
		expect(controller.getSnapshot()).toEqual({ status: "loading" });
		expect(seen).toHaveLength(1);
		await controller.load();
		expect(port.getSchedulingNotice).toHaveBeenCalledOnce();
	});

	it("survives an observer that throws", async () => {
		const { answers, controller } = harness();
		controller.subscribe(() => {
			throw new Error("DYTEST observer");
		});
		const loaded = controller.load();
		await vi.waitFor(() => expect(answers).toHaveLength(1));
		answers[0]?.resolve({ acknowledgedAt: 5 });
		await loaded;
		expect(controller.getSnapshot()).toEqual({ status: "acknowledged" });
	});
});
