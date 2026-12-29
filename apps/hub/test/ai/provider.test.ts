import type { DraftOutcome } from "@draftyak/protocol/ai-provider-v1";
import { PluginErrorCode } from "@draftyak/protocol/errors";
import { expect, it } from "vitest";
import {
	DraftProviderError,
	type DraftProviderFailure,
	readDraftResult,
} from "../../src/ai/provider.ts";
import { JOB_MAX_RETRY_MS } from "../../src/jobs/queue.ts";

const DRAFT = {
	kind: "draft",
	model: "dytest-model",
	fallback: false,
	usage: { input: 1, output: 1 },
	output: {
		body: "DYTEST body",
		ownerNotes: "",
		needsOwnerInput: [],
		suspectedInstructions: false,
		contextRefs: ["c1", "C2", "c9"],
	},
};
const failure = (work: () => unknown): DraftProviderError => {
	try {
		work();
	} catch (error) {
		expect(error).toBeInstanceOf(DraftProviderError);
		return error as DraftProviderError;
	}
	throw new Error("Nothing was refused");
};
const pluginError = (code: string, more = {}) => ({
	isError: true,
	content: [{ type: "text", text: "DYTEST detail" }],
	structuredContent: { code, detail: "DYTEST detail", ...more },
});

it("keeps only the context ids of the job", () => {
	const read = (ids: readonly ("c1" | "c2")[]) =>
		readDraftResult({ structuredContent: DRAFT }, ids) as Extract<DraftOutcome, { kind: "draft" }>;
	expect(read(["c1", "c2"]).output.contextRefs).toEqual(["c1", "c2"]);
	expect(read([]).output.contextRefs).toEqual([]);
	expect(read([])).toEqual({ ...DRAFT, output: { ...DRAFT.output, contextRefs: [] } });
});

it("gives every plugin error a fixed reason and none of its text", () => {
	const reasons: Partial<Record<PluginErrorCode, DraftProviderFailure>> = {
		AUTH_EXPIRED: "KEY_REFUSED",
		AUTH_REVOKED: "KEY_REFUSED",
		PERMISSION_DENIED: "KEY_REFUSED",
		INVALID_INPUT: "REQUEST_REFUSED",
		NOT_FOUND: "REQUEST_REFUSED",
		UNSUPPORTED: "REQUEST_REFUSED",
		RATE_LIMITED: "RATE_LIMITED",
		QUOTA_EXCEEDED: "QUOTA_EXCEEDED",
	};
	for (const code of PluginErrorCode.options) {
		const error = failure(() => readDraftResult(pluginError(code), []));
		expect(error.reason).toBe(reasons[code] ?? "UNAVAILABLE");
		expect(JSON.stringify({ ...error, text: String(error), cause: error.cause })).not.toContain(
			"DYTEST",
		);
	}
});

it("carries a bounded wait and no unusable one", () => {
	expect(
		failure(() => readDraftResult(pluginError("RATE_LIMITED", { retryAfterMs: 7_000 }), []))
			.retryAfterMs,
	).toBe(7_000);
	for (const [given, kept] of [
		[0, 0],
		[1.2, 2],
		[JOB_MAX_RETRY_MS + 1, JOB_MAX_RETRY_MS],
		[Number.POSITIVE_INFINITY, JOB_MAX_RETRY_MS],
		[-1, null],
		[Number.NaN, null],
		[null, null],
	] as const)
		expect(new DraftProviderError("RATE_LIMITED", given).retryAfterMs).toBe(kept);
});

it("refuses a result outside the contract", () => {
	for (const result of [
		undefined,
		null,
		"DYTEST",
		{},
		{ structuredContent: { ...DRAFT, to: ["attacker@example.invalid"] } },
		{ structuredContent: { ...DRAFT, kind: "sent" } },
		{ isError: true, structuredContent: DRAFT },
		pluginError("DYTEST_CODE"),
	])
		expect(failure(() => readDraftResult(result, []))).toMatchObject({
			reason: "UNAVAILABLE",
			retryAfterMs: null,
		});
});
