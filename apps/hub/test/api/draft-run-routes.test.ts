import { canonicalize } from "@draftyak/protocol/jcs";
import { describe, expect, it, vi } from "vitest";
import type { DraftAskAnswer, DraftRunView } from "../../src/ai/drafting-service.ts";
import { DRAFT_ASK_MAX_BYTES, DRAFT_RUN_MAX_BYTES } from "../../src/api/draft-run-paths.ts";
import { createNativeDraftRunApiRoutes } from "../../src/api/draft-run-routes.ts";
import { AuthzError } from "../../src/authz/errors.ts";
import type { NativeDevicePeer } from "../../src/authz/native-peer.ts";

const peer = Object.freeze({}) as NativeDevicePeer;
const DRAFT = "01JAZ3W3B6Q8M2V0G5T9K4X7RH";
const RUN = "01JAZ3W3B6Q8M2V0G5T9K4X7RJ";
const BASE = "/api/v1/draft-runs";
const run: DraftRunView = Object.freeze({
	id: RUN,
	draftId: DRAFT,
	accountId: DRAFT,
	instanceId: DRAFT,
	state: "RUNNING",
	reason: null,
	destination: null,
	model: "dytest-model:1",
	tokens: null,
	draftRev: null,
	ownerNotes: null,
	questions: [],
	omittedMessages: null,
	truncatedCharacters: null,
	retryAt: null,
	startedAt: 1,
	finishedAt: null,
});
const started: DraftAskAnswer = { outcome: "started", refusal: null, run };
const invalid = { status: 400, body: { code: "INVALID_REQUEST" } };
const unavailable = { status: 503, body: { code: "UNAVAILABLE" } };

function double() {
	return {
		ask: vi.fn(async (): Promise<DraftAskAnswer | "INVALID_REQUEST" | undefined> => started),
		read: vi.fn((): DraftRunView | undefined => run),
		stop: vi.fn(async (): Promise<DraftRunView | undefined> => run),
	};
}
type Service = ReturnType<typeof double>;
async function call(
	service: Service | undefined,
	method: string,
	path: string,
	body?: unknown,
	current?: () => void,
) {
	const bytes =
		body === undefined
			? undefined
			: Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
	const answer = await createNativeDraftRunApiRoutes(service).dispatch(
		peer,
		method,
		path,
		bytes,
		current,
	);
	if (answer === undefined) return undefined;
	return { status: answer.status, body: JSON.parse(Buffer.from(answer.body).toString()) };
}
const ask = { draftId: DRAFT, expectedRev: 3, instruction: "Say\r\nyes", routingRevision: 4 };

describe("the draft run routes", () => {
	it("ask as the owner, with the request's own time limit", async () => {
		const service = double();
		const current = vi.fn();
		expect(await call(service, "POST", BASE, ask, current)).toEqual({ status: 200, body: started });
		const unseen = { ...ask, routingRevision: null };
		expect((await call(service, "POST", BASE, unseen))?.status).toBe(200);
		const instruction = "Say\nyes";
		expect(service.ask.mock.calls).toEqual([
			[peer, { ...ask, instruction }, "owner-draft", current],
			[peer, { ...unseen, instruction }, "owner-draft", undefined],
		]);
	});

	it("read and stop the run that the path names", async () => {
		const service = double();
		expect(await call(service, "GET", `${BASE}/${RUN}`)).toEqual({ status: 200, body: run });
		expect(service.read.mock.calls).toEqual([[peer, RUN]]);
		expect(service.stop).not.toHaveBeenCalled();
		expect(await call(service, "POST", `${BASE}/${RUN}/stop`)).toEqual({ status: 200, body: run });
		expect(service.stop.mock.calls).toEqual([[peer, RUN]]);
	});

	it("take an instruction of 8,000 bytes, however it is escaped, and no longer one", async () => {
		const service = double();
		const escaped = (count: number): string =>
			`{"draftId":"${DRAFT}","expectedRev":1,"instruction":"${"\\u0001".repeat(count)}","routingRevision":${Number.MAX_SAFE_INTEGER}}`;
		expect(Buffer.byteLength(escaped(8000))).toBeLessThanOrEqual(DRAFT_ASK_MAX_BYTES);
		expect((await call(service, "POST", BASE, escaped(8000)))?.status).toBe(200);
		expect(await call(service, "POST", BASE, escaped(8001))).toEqual(invalid);
		const wide = { ...ask, instruction: "\u00e9".repeat(4001) };
		expect(await call(service, "POST", BASE, wide)).toEqual(invalid);
		expect(service.ask).toHaveBeenCalledOnce();
	});

	it.each([
		["GET", BASE, undefined],
		["PUT", BASE, ask],
		["POST", BASE, undefined],
		["POST", BASE, "{"],
		["POST", BASE, { ...ask, extra: 1 }],
		["POST", BASE, { ...ask, instruction: undefined }],
		["POST", BASE, { ...ask, routingRevision: undefined }],
		["POST", BASE, { ...ask, draftId: "not-an-id" }],
		["POST", BASE, { ...ask, expectedRev: 0 }],
		["POST", BASE, { ...ask, expectedRev: "1" }],
		["POST", BASE, { ...ask, instruction: null }],
		["POST", BASE, { ...ask, routingRevision: -1 }],
		["POST", BASE, { ...ask, routingRevision: 1.5 }],
		["POST", BASE, { ...ask, routingRevision: "4" }],
		[
			"POST",
			BASE,
			`{"draftId":"${DRAFT}","expectedRev":1,"instruction":"\\ud800","routingRevision":4}`,
		],
		["POST", `${BASE}?draftId=${DRAFT}`, ask],
		["GET", `${BASE}/${RUN}`, {}],
		["GET", `${BASE}/${RUN}?x=1`, undefined],
		["GET", `${BASE}/not-an-id`, undefined],
		["GET", `${BASE}/${"I".repeat(26)}`, undefined],
		["GET", `${BASE}/${RUN}/stop`, undefined],
		["POST", `${BASE}/${RUN}`, undefined],
		["POST", `${BASE}/${RUN}/stop`, {}],
		["POST", `${BASE}/${RUN}/stop/`, undefined],
	])("refuse %s %s with %j", async (method, path, body) => {
		const service = double();
		expect(await call(service, method, path, body)).toEqual(invalid);
		for (const used of Object.values(service)) expect(used).not.toHaveBeenCalled();
	});

	it("leave every other path to the other routes", async () => {
		for (const path of ["/api/v1/drafts", `${BASE}x`, `${BASE}-x/${RUN}`, "/api/v1/settings"])
			expect(await call(double(), "GET", path)).toBeUndefined();
	});

	it("answer what the service says without its words", async () => {
		const service = double();
		service.read.mockReturnValueOnce(undefined);
		expect(await call(service, "GET", `${BASE}/${RUN}`)).toEqual({
			status: 404,
			body: { code: "NOT_FOUND" },
		});
		service.ask.mockResolvedValueOnce("INVALID_REQUEST");
		expect(await call(service, "POST", BASE, ask)).toEqual(invalid);
		service.stop.mockRejectedValueOnce(new AuthzError("CAPABILITY_MISSING"));
		expect(await call(service, "POST", `${BASE}/${RUN}/stop`)).toEqual({
			status: 403,
			body: { code: "FORBIDDEN" },
		});
		service.ask.mockRejectedValueOnce(new Error("DYTEST secret text"));
		expect(await call(service, "POST", BASE, ask)).toEqual(unavailable);
		service.read.mockImplementationOnce(() => {
			throw new Error("DYTEST secret text");
		});
		expect(await call(service, "GET", `${BASE}/${RUN}`)).toEqual(unavailable);
	});

	it("refuse an answer over their limit; the longest notes fit", async () => {
		const service = double();
		const longest = {
			...run,
			state: "SUCCEEDED" as const,
			model: "m".repeat(256),
			ownerNotes: "n".repeat(1000),
			questions: Array(5).fill("q".repeat(300)),
			omittedMessages: Number.MAX_SAFE_INTEGER,
			truncatedCharacters: Number.MAX_SAFE_INTEGER,
		};
		service.read.mockReturnValueOnce(longest);
		expect((await call(service, "GET", `${BASE}/${RUN}`))?.status).toBe(200);
		// What a run can store at most, beside the fixed fields.
		expect(
			Buffer.byteLength(canonicalize({ ...longest, ownerNotes: "", questions: [] })),
		).toBeLessThan(DRAFT_RUN_MAX_BYTES - 16_384);
		service.read.mockReturnValueOnce({ ...run, ownerNotes: "n".repeat(DRAFT_RUN_MAX_BYTES) });
		expect(await call(service, "GET", `${BASE}/${RUN}`)).toEqual(unavailable);
	});

	it("are unavailable on a hub that has no provider to draft with", async () => {
		expect(await call(undefined, "POST", BASE, ask)).toEqual(unavailable);
		expect(await call(undefined, "GET", `${BASE}/${RUN}`)).toEqual(unavailable);
		expect(await call(undefined, "POST", `${BASE}/${RUN}/stop`)).toEqual(unavailable);
		expect(await call(undefined, "POST", BASE, "{")).toEqual(invalid);
	});
});
