import { afterAll, beforeAll, expect, it } from "vitest";
import {
	createNativeOutboxReadContext,
	type NativeOutboxReadContext,
} from "../../src/api/device/outbox-context.ts";
import { createNativeApiRouter } from "../../src/api/router.ts";
import { SCHEDULED_PAGE_SIZE, type ScheduledSendPage } from "../../src/api/scheduling-outbox.ts";
import { SCHEDULED_PAGE_MAX_BYTES } from "../../src/api/scheduling-paths.ts";
import {
	createNativeRuntimeState,
	type NativeRuntimeState,
} from "../../src/lifecycle/native-runtime-state.ts";
import { type SchedulingFixture, schedulingFixture } from "./scheduling-fixture.ts";

let f: SchedulingFixture;
let runtime: NativeRuntimeState;
let outbox: NativeOutboxReadContext;

beforeAll(async () => {
	f = await schedulingFixture();
	runtime = createNativeRuntimeState(f.session, "sidecar");
	outbox = createNativeOutboxReadContext(f.session, f.expiry.base.native.key, runtime);
}, 120_000);

afterAll(async () => {
	outbox?.close();
	await runtime?.close();
	await f?.close();
});

it("lists more sends than one page holds, each of them once", async () => {
	const ids: string[] = [];
	for (let count = 0; count <= SCHEDULED_PAGE_SIZE; count += 1)
		ids.push((await f.expiry.approve("at", count % 2 === 0 ? "email" : "chat")).id);
	const router = createNativeApiRouter(f.session, { outbox, runtime });
	const page = (query: string): ScheduledSendPage => {
		const answer = router.dispatch(
			f.expiry.base.device.peer,
			"GET",
			`/api/v1/scheduling/outbox${query}`,
			undefined,
		);
		expect(answer.status).toBe(200);
		expect(answer.body.byteLength).toBeLessThanOrEqual(SCHEDULED_PAGE_MAX_BYTES);
		return JSON.parse(new TextDecoder().decode(answer.body)) as ScheduledSendPage;
	};
	const first = page("");
	expect(first.sends).toHaveLength(SCHEDULED_PAGE_SIZE);
	expect(first.nextId).toBe(first.sends.at(-1)?.item.id);
	const second = page(`?afterId=${first.nextId}`);
	expect(second.nextId).toBeNull();
	expect([...first.sends, ...second.sends].map(({ item }) => item.id)).toEqual(ids.toSorted());
});
