// @vitest-environment node
import type { ApiOutboxCancelResult, ApiScheduledSendPage } from "@draftyak/client";
import { type ApiTransport, createApiClient } from "@draftyak/client";
import type { ScheduleAt } from "@draftyak/protocol/snapshot";
import { describe, expect, it, vi } from "vitest";
import {
	createScheduledSendsController,
	type ScheduledActionStatus,
	type ScheduledSendsPort,
	SendApprovalError,
	type SendApprovalPort,
	type SendApprovalProblem,
} from "../../src/desktop-scheduling/scheduled-sends-controller.ts";
import { proposal } from "../composer/draft-fixtures.ts";
import { NOW, page, send, ulid, ZONE } from "./sends-fixture.ts";

const schedule: ScheduleAt = Object.freeze({
	kind: "at",
	notBefore: NOW + 3_600_000,
	zone: ZONE,
	localWallTime: "2026-12-18T11:00-06:00",
	latenessSec: 900,
	holdIfNewInbound: false,
});
const cancelled = (id: string): ApiOutboxCancelResult => ({
	outboxId: id,
	outcome: "cancelled",
	state: "CANCELLED",
	stateReason: null,
});
const unchanged = (
	id: string,
	state: ApiOutboxCancelResult["state"],
	stateReason: ApiOutboxCancelResult["stateReason"] = null,
): ApiOutboxCancelResult => ({ outboxId: id, outcome: "unchanged", state, stateReason });

/** The send that a new approval is asked for. */
const asked = proposal(70, "PENDING_APPROVAL");
/** Another send of the draft that belongs to send(draft). */
const again = (sequence: number, draft: number, options?: Parameters<typeof send>[1]) => {
	const other = send(sequence, options);
	return { ...other, item: { ...other.item, draftId: ulid(5000 + draft) } } as typeof other;
};

function harness(first: ApiScheduledSendPage = page([send(1), send(2, { reason: "missed" })])) {
	const order: string[] = [];
	const port = {
		pageScheduledSends: vi.fn<ScheduledSendsPort["pageScheduledSends"]>(async () => {
			order.push("list");
			return first;
		}),
		cancelOutboxItem: vi.fn<ScheduledSendsPort["cancelOutboxItem"]>(async (id) => {
			order.push("cancel");
			return cancelled(id);
		}),
		getOutboxItem: vi.fn<ScheduledSendsPort["getOutboxItem"]>(async () => {
			order.push("item");
			return asked;
		}),
	};
	const approval = {
		requestApproval: vi.fn<SendApprovalPort["requestApproval"]>(async () => {
			order.push("approval");
			return asked;
		}),
	};
	const controller = createScheduledSendsController(port, approval);
	const statuses: ScheduledActionStatus[] = [];
	controller.subscribe(() => {
		const status = controller.getSnapshot().action?.status;
		if (status !== undefined && status !== statuses.at(-1)) statuses.push(status);
	});
	return { port, approval, controller, statuses, order };
}

describe("reading the scheduled sends", () => {
	it("collects every page and keeps one answer", async () => {
		const { port, controller } = harness();
		const pages = [
			page([send(1), send(2)], { nextId: ulid(2) }),
			page([send(3)], { nextId: ulid(3), holdsKnown: false }),
			page([send(4)], { scheduling: { mode: "service", scheduler: "running", syncPaused: true } }),
		];
		port.pageScheduledSends.mockImplementation(async () => pages.shift() ?? page([]));
		await controller.load();
		const { list, reading } = controller.getSnapshot();
		expect(reading).toBe("current");
		expect(list?.sends.map(({ item }) => item.id)).toEqual([1, 2, 3, 4].map(ulid));
		expect(list).toMatchObject({
			holdsKnown: false,
			complete: true,
			scheduling: { mode: "service", syncPaused: true },
		});
		expect(Object.isFrozen(list?.sends)).toBe(true);
		expect(port.pageScheduledSends.mock.calls.map(([afterId]) => afterId)).toEqual([
			null,
			ulid(2),
			ulid(3),
		]);
	});

	it("stops at a cursor that stands still and at its page limit", async () => {
		const { port, controller } = harness(page([send(1)], { nextId: ulid(1) }));
		await controller.load();
		expect(controller.getSnapshot()).toMatchObject({ list: null, reading: "failed" });
		expect(port.pageScheduledSends).toHaveBeenCalledTimes(2);

		let next = 0;
		port.pageScheduledSends.mockClear().mockImplementation(async () => {
			next += 1;
			return page([send(next)], { nextId: ulid(next) });
		});
		await controller.load();
		expect(port.pageScheduledSends).toHaveBeenCalledTimes(40);
		expect(controller.getSnapshot().list).toMatchObject({ complete: false });
	});

	it("keeps the last list when a newer one can't be read", async () => {
		const { port, controller } = harness();
		await controller.load();
		const { list } = controller.getSnapshot();
		port.pageScheduledSends.mockRejectedValueOnce(new Error("DYTEST offline"));
		await controller.load();
		expect(controller.getSnapshot()).toEqual({ list, reading: "failed", action: null });
	});

	it("reads again when something changed during a read", async () => {
		const { port, controller } = harness();
		const answers: PromiseWithResolvers<ApiScheduledSendPage>[] = [];
		port.pageScheduledSends.mockImplementation(() => {
			const answer = Promise.withResolvers<ApiScheduledSendPage>();
			answers.push(answer);
			return answer.promise;
		});
		const first = controller.load();
		await vi.waitFor(() => expect(answers).toHaveLength(1));
		const live = controller.refetch(new AbortController().signal);
		answers[0]?.resolve(page([send(1)]));
		await vi.waitFor(() => expect(answers).toHaveLength(2));
		expect(controller.getSnapshot().list).toBeNull();
		answers[1]?.resolve(page([]));
		await Promise.all([first, live]);
		expect(controller.getSnapshot().list?.sends).toEqual([]);
	});

	it("rejects a live refresh that failed, was aborted or came after closing", async () => {
		const { port, controller } = harness();
		const refused = /^Scheduled sends unavailable$/;
		await expect(controller.refetch(AbortSignal.abort())).rejects.toThrow(refused);
		expect(port.pageScheduledSends).not.toHaveBeenCalled();
		port.pageScheduledSends.mockRejectedValueOnce(new Error("DYTEST offline"));
		await expect(controller.refetch(new AbortController().signal)).rejects.toThrow(refused);
		const answer = Promise.withResolvers<ApiScheduledSendPage>();
		port.pageScheduledSends.mockReturnValueOnce(answer.promise);
		const stop = new AbortController();
		const live = controller.refetch(stop.signal);
		stop.abort();
		await expect(live).rejects.toThrow(refused);
		answer.resolve(page([]));
		await expect(controller.refetch(new AbortController().signal)).resolves.toBeUndefined();
		await controller.close();
		await expect(controller.refetch(new AbortController().signal)).rejects.toThrow(refused);
	});
});

describe("changing a scheduled send", () => {
	it("cancels exactly the listed send and asks for no approval", async () => {
		const { port, approval, controller, statuses, order } = harness();
		await controller.cancel(ulid(1));
		expect(port.cancelOutboxItem).not.toHaveBeenCalled();
		await controller.load();
		await controller.cancel(ulid(77));
		expect(port.cancelOutboxItem).not.toHaveBeenCalled();
		await controller.cancel(ulid(1));
		expect(port.cancelOutboxItem).toHaveBeenCalledExactlyOnceWith(ulid(1), {
			signal: expect.any(AbortSignal),
		});
		expect(statuses).toEqual(["cancelling", "cancelled"]);
		expect(order).toEqual(["list", "cancel", "list"]);
		expect(approval.requestApproval).not.toHaveBeenCalled();
		controller.dismiss();
		expect(controller.getSnapshot().action).toBeNull();
	});

	it.each([
		["reschedule", schedule],
		["sendNow", { kind: "now" }],
	] as const)("%s cancels first and only then asks for a new approval", async (method, wanted) => {
		const { port, approval, controller, statuses, order } = harness();
		await controller.load();
		const answer = Promise.withResolvers<ApiOutboxCancelResult>();
		port.cancelOutboxItem.mockReturnValueOnce(answer.promise);
		const done =
			method === "reschedule"
				? controller.reschedule(ulid(1), schedule)
				: controller.sendNow(ulid(1));
		await vi.waitFor(() => expect(port.cancelOutboxItem).toHaveBeenCalledOnce());
		expect(approval.requestApproval).not.toHaveBeenCalled();
		answer.resolve(cancelled(ulid(1)));
		await done;
		expect(approval.requestApproval).toHaveBeenCalledExactlyOnceWith(
			{ draftId: ulid(5001), accountId: ulid(9001), rev: 4, schedule: wanted },
			{ signal: expect.any(AbortSignal) },
		);
		expect(Object.isFrozen(approval.requestApproval.mock.calls[0]?.[0])).toBe(true);
		expect(statuses).toEqual(["cancelling", "requesting", "approval_requested"]);
		expect(order).toEqual(["list", "approval", "list", "item"]);
		expect(port.getOutboxItem).toHaveBeenCalledExactlyOnceWith(asked.id, {
			signal: expect.any(AbortSignal),
		});
		expect(controller.getSnapshot().action).toMatchObject({ item: asked, problem: null });
	});

	it("follows the new send until it is over", async () => {
		const { port, controller } = harness();
		await controller.load();
		await controller.sendNow(ulid(1));
		for (const state of ["APPROVED", "SENDING", "SENT"] as const) {
			const item = proposal(70, state);
			port.getOutboxItem.mockResolvedValueOnce(item);
			await controller.refetch(new AbortController().signal);
			expect(controller.getSnapshot().action).toMatchObject({ status: "approval_requested", item });
		}
		port.getOutboxItem.mockClear();
		await controller.refetch(new AbortController().signal);
		expect(port.getOutboxItem).not.toHaveBeenCalled();
	});

	it("leaves a new time to the list once it is approved", async () => {
		const { port, controller } = harness();
		await controller.load();
		await controller.reschedule(ulid(1), schedule);
		expect(controller.getSnapshot().action?.item).toEqual(asked);
		port.pageScheduledSends.mockResolvedValue(page([again(4, 1)]));
		port.getOutboxItem.mockResolvedValue(proposal(70, "SCHEDULED"));
		await controller.refetch(new AbortController().signal);
		expect(controller.getSnapshot().action).toMatchObject({
			status: "scheduled_again",
			item: null,
		});
	});

	it("forgets the new send once the hub doesn't have it any more", async () => {
		const { port, controller } = harness();
		await controller.load();
		await controller.sendNow(ulid(1));
		port.getOutboxItem.mockRejectedValueOnce(
			Object.assign(new Error("DYTEST"), { code: "NOT_FOUND" }),
		);
		await controller.refetch(new AbortController().signal);
		expect(controller.getSnapshot()).toMatchObject({
			reading: "current",
			action: { status: "approval_requested", item: null },
		});
	});

	it("shows the new list but reports a failed reading when only the new send can't be read", async () => {
		const { port, controller } = harness();
		await controller.load();
		await controller.sendNow(ulid(1));
		port.pageScheduledSends.mockResolvedValue(page([send(3)]));
		port.getOutboxItem.mockRejectedValueOnce(new Error("DYTEST offline"));
		await expect(controller.refetch(new AbortController().signal)).rejects.toThrow();
		expect(controller.getSnapshot()).toMatchObject({
			list: { sends: [{ item: { id: ulid(3) } }] },
			reading: "failed",
			action: { item: asked },
		});
	});

	it("keeps the report of an action that began while an older send was read", async () => {
		const { port, controller } = harness();
		await controller.load();
		await controller.sendNow(ulid(1));
		const answer = Promise.withResolvers<typeof asked>();
		port.getOutboxItem.mockReturnValueOnce(answer.promise);
		const reading = controller.load();
		await vi.waitFor(() => expect(port.getOutboxItem).toHaveBeenCalledTimes(2));
		port.cancelOutboxItem.mockResolvedValueOnce(unchanged(ulid(2), "SENDING"));
		const acting = controller.cancel(ulid(2));
		await vi.waitFor(() =>
			expect(controller.getSnapshot().action).toMatchObject({ status: "too_late" }),
		);
		answer.resolve(proposal(70, "SENT"));
		await Promise.all([reading, acting]);
		expect(controller.getSnapshot().action).toMatchObject({
			status: "too_late",
			send: { item: { id: ulid(2) } },
			item: null,
		});
	});

	it("asks again for a missed send, which the hub no longer has to cancel", async () => {
		const { port, approval, controller, statuses } = harness();
		await controller.load();
		port.cancelOutboxItem.mockResolvedValueOnce(unchanged(ulid(2), "NEEDS_REAPPROVAL", "missed"));
		await controller.reschedule(ulid(2), schedule);
		expect(approval.requestApproval).toHaveBeenCalledOnce();
		expect(statuses.at(-1)).toBe("approval_requested");
	});

	it.each(["SENDING", "RETRY_WAIT", "UNKNOWN", "SENT", "FAILED", "EXPIRED"] as const)(
		"stops when the send is already %s",
		async (state) => {
			const { port, approval, controller } = harness();
			await controller.load();
			port.cancelOutboxItem.mockImplementation(async (id) => unchanged(id, state));
			for (const change of [
				() => controller.reschedule(ulid(1), schedule),
				() => controller.sendNow(ulid(1)),
				() => controller.cancel(ulid(1)),
			]) {
				await change();
				expect(controller.getSnapshot().action).toMatchObject({ status: "too_late", state });
			}
			await controller.retry();
			expect(port.cancelOutboxItem).toHaveBeenCalledTimes(3);
			expect(approval.requestApproval).not.toHaveBeenCalled();
		},
	);

	it("never asks for an approval while the cancellation is unconfirmed", async () => {
		const { port, approval, controller, statuses } = harness();
		await controller.load();
		const hostile = Object.defineProperty(new Error("DYTEST"), "code", {
			get: () => {
				throw new Error("DYTEST getter");
			},
		});
		for (const error of [new Error("DYTEST lost"), hostile, undefined]) {
			port.cancelOutboxItem.mockRejectedValueOnce(error);
			await controller.reschedule(ulid(1), schedule);
			expect(controller.getSnapshot().action).toMatchObject({ status: "unconfirmed", state: null });
		}
		expect(approval.requestApproval).not.toHaveBeenCalled();
		// The first request had reached the hub after all; the repeat learns that and goes on.
		port.cancelOutboxItem.mockResolvedValueOnce(unchanged(ulid(1), "CANCELLED"));
		await controller.retry();
		expect(approval.requestApproval).toHaveBeenCalledOnce();
		expect(approval.requestApproval.mock.calls[0]?.[0]).toMatchObject({ schedule });
		expect(statuses.at(-1)).toBe("approval_requested");
	});

	it("reports a send that the hub no longer has", async () => {
		const { port, approval, controller } = harness();
		await controller.load();
		port.cancelOutboxItem.mockRejectedValueOnce(
			Object.assign(new Error("DYTEST"), { code: "NOT_FOUND" }),
		);
		await controller.sendNow(ulid(1));
		expect(controller.getSnapshot().action?.status).toBe("missing");
		await controller.retry();
		expect(port.cancelOutboxItem).toHaveBeenCalledOnce();
		expect(approval.requestApproval).not.toHaveBeenCalled();
	});

	it.each<[SendApprovalProblem, Error]>([
		["unknown", new Error("DYTEST window")],
		["changed", new SendApprovalError("changed")],
		["FLAGS_CHANGED", new SendApprovalError("FLAGS_CHANGED")],
	])("says %s when the send is cancelled but no new one waits", async (problem, error) => {
		const { port, approval, controller, statuses } = harness();
		await controller.load();
		approval.requestApproval.mockRejectedValueOnce(error);
		await controller.sendNow(ulid(1));
		expect(controller.getSnapshot().action).toMatchObject({
			intent: "send_now",
			status: "approval_failed",
			state: "CANCELLED",
			item: null,
			problem,
		});
		expect(port.getOutboxItem).not.toHaveBeenCalled();
		port.cancelOutboxItem.mockResolvedValueOnce(unchanged(ulid(1), "CANCELLED"));
		await controller.retry();
		expect(approval.requestApproval).toHaveBeenCalledTimes(2);
		expect(statuses.at(-1)).toBe("approval_requested");
		expect(controller.getSnapshot().action).toMatchObject({ item: asked, problem: null });
	});

	it("replaces its report when the draft is scheduled again later", async () => {
		const { port, controller } = harness();
		await controller.load();
		await controller.cancel(ulid(1));
		port.pageScheduledSends.mockResolvedValue(page([again(3, 1, { reason: "missed" })]));
		await controller.load();
		expect(controller.getSnapshot().action?.status).toBe("cancelled");
		port.pageScheduledSends.mockResolvedValue(page([again(4, 1)]));
		await controller.refetch(new AbortController().signal);
		expect(controller.getSnapshot().action).toMatchObject({
			status: "scheduled_again",
			send: { item: { id: ulid(1) } },
		});
		await controller.retry();
		expect(port.cancelOutboxItem).toHaveBeenCalledOnce();
		controller.dismiss();
		expect(controller.getSnapshot().action).toBeNull();
	});

	it.each(["cancel", "reschedule", "sendNow"] as const)(
		"%s from an old list never touches a draft that is scheduled again",
		async (method) => {
			const { port, approval, controller, statuses } = harness();
			await controller.load();
			port.cancelOutboxItem.mockImplementation(async (id) => unchanged(id, "CANCELLED"));
			port.pageScheduledSends.mockResolvedValue(page([again(3, 1)]));
			await controller[method](ulid(1), schedule);
			expect(statuses).toEqual(["cancelling", "scheduled_again"]);
			expect(approval.requestApproval).not.toHaveBeenCalled();
		},
	);

	it("learns from the list what happened to the draft after a lost answer", async () => {
		const { port, approval, controller, statuses } = harness();
		await controller.load();
		port.cancelOutboxItem.mockRejectedValueOnce(new Error("DYTEST lost"));
		await controller.cancel(ulid(1));
		port.cancelOutboxItem.mockImplementation(async (id) => unchanged(id, "CANCELLED"));
		port.pageScheduledSends.mockRejectedValue(new Error("DYTEST offline"));
		await controller.retry();
		expect(controller.getSnapshot().action?.status).toBe("unconfirmed");
		port.pageScheduledSends.mockResolvedValue(page([again(3, 1)]));
		await controller.retry();
		expect(statuses).toEqual([
			"cancelling",
			"unconfirmed",
			"cancelling",
			"unconfirmed",
			"cancelling",
			"scheduled_again",
		]);
		expect(approval.requestApproval).not.toHaveBeenCalled();
	});

	it.each(["restored", "not_found"] as const)(
		"warns first when the hub answers %s for a send listed as scheduled",
		async (reason) => {
			const { port, approval, controller, statuses } = harness();
			await controller.load();
			port.cancelOutboxItem.mockImplementation(async (id) =>
				unchanged(id, "NEEDS_REAPPROVAL", reason),
			);
			await controller.cancel(ulid(1));
			await controller.reschedule(ulid(1), schedule);
			await controller.sendNow(ulid(1));
			await controller.retry();
			expect(statuses).toEqual([1, 2, 3].flatMap(() => ["cancelling", "may_have_gone_out"]));
			expect(approval.requestApproval).not.toHaveBeenCalled();
			// The refreshed list carries the warning, so its buttons may go on.
			port.pageScheduledSends.mockResolvedValue(page([send(1, { reason })]));
			await controller.load();
			await controller.cancel(ulid(1));
			expect(controller.getSnapshot().action?.status).toBe("may_have_gone_out");
			await controller.reschedule(ulid(1), schedule);
			expect(approval.requestApproval).toHaveBeenCalledOnce();
			expect(controller.getSnapshot().action?.status).toBe("approval_requested");
		},
	);

	it("runs one change at a time", async () => {
		const { port, approval, controller } = harness();
		await controller.load();
		const answer = Promise.withResolvers<ApiOutboxCancelResult>();
		port.cancelOutboxItem.mockReturnValueOnce(answer.promise);
		const first = controller.cancel(ulid(1));
		await controller.sendNow(ulid(1));
		await controller.reschedule(ulid(2), schedule);
		await controller.retry();
		controller.dismiss();
		expect(controller.getSnapshot().action?.status).toBe("cancelling");
		answer.resolve(cancelled(ulid(1)));
		await first;
		expect(port.cancelOutboxItem).toHaveBeenCalledOnce();
		expect(approval.requestApproval).not.toHaveBeenCalled();
	});

	it("asks for nothing more once it is closed", async () => {
		const { port, approval, controller } = harness();
		await controller.load();
		const answer = Promise.withResolvers<ApiOutboxCancelResult>();
		port.cancelOutboxItem.mockReturnValueOnce(answer.promise);
		void controller.reschedule(ulid(1), schedule);
		await vi.waitFor(() => expect(port.cancelOutboxItem).toHaveBeenCalledOnce());
		let closed = false;
		const closing = controller.close().then(() => {
			closed = true;
		});
		expect(port.cancelOutboxItem.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
		await Promise.resolve();
		expect(closed).toBe(false);
		// A transport that ignores the abort still answers.
		answer.resolve(cancelled(ulid(1)));
		await closing;
		await controller.sendNow(ulid(1));
		expect(approval.requestApproval).not.toHaveBeenCalled();
		expect(port.cancelOutboxItem).toHaveBeenCalledOnce();
		expect(port.pageScheduledSends).toHaveBeenCalledOnce();
	});
});

it("works with the hub's typed client", async () => {
	const answers = [
		[200, page([send(1), send(2)])],
		[200, cancelled(ulid(1))],
		[200, page([send(2)])],
		[200, asked],
		[404, { code: "NOT_FOUND" }],
		[200, page([])],
	] as const;
	const requests: string[] = [];
	const transport: ApiTransport = {
		async fetch(request) {
			const [status, body] = answers[requests.length] ?? [500, {}];
			requests.push(`${request.method} ${new URL(request.url).pathname}`);
			return new Response(JSON.stringify(body), {
				status,
				headers: { "content-type": "application/json" },
			});
		},
	};
	const baseUrl = new URL("https://dytest-hub.example.invalid");
	const requestApproval = vi.fn<SendApprovalPort["requestApproval"]>(async () => asked);
	const controller = createScheduledSendsController(createApiClient({ baseUrl, transport }), {
		requestApproval,
	});
	await controller.load();
	await controller.sendNow(ulid(1));
	expect(controller.getSnapshot()).toMatchObject({
		reading: "current",
		action: { status: "approval_requested" },
	});
	await controller.reschedule(ulid(2), schedule);
	expect(controller.getSnapshot()).toMatchObject({
		list: { sends: [] },
		action: { status: "missing" },
	});
	const list = "GET /api/v1/scheduling/outbox";
	const cancel = (id: string) => `POST /api/v1/scheduling/outbox/${id}/cancel`;
	const item = `GET /api/v1/outbox/${asked.id}`;
	expect(requests).toEqual([list, cancel(ulid(1)), list, item, cancel(ulid(2)), list]);
	expect(requestApproval).toHaveBeenCalledOnce();
});
