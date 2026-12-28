import { expect, it } from "vitest";
import {
	asNativeCode,
	callFailureText,
	nativeCode,
	wayToHub,
} from "../../src/desktop/call-failures.ts";

const GENERAL = callFailureText(null);

it.each([
	["HUB_ADDRESS_UNKNOWN", /didn't answer/],
	["HUB_ANSWER_INVALID", /couldn't read your hub's answer/],
	["HUB_EARLIER_EPOCH", /earlier state/],
	["HUB_FORGET_UNFINISHED", /began to forget/],
	["HUB_IDENTITY_MISMATCH", /isn't the one that this app knows/],
	["HUB_NOT_OPEN", /isn't connected to your hub at the moment/],
	["HUB_NOT_PAIRED", /isn't connected to a hub/],
	["HUB_NOT_READY", /isn't connected to your hub at the moment/],
	["HUB_OTHER_DEVICE", /earlier state/],
	["HUB_TIMED_OUT", /didn't answer/],
	["HUB_TOO_MANY_CALLS", /too much at once/],
	["HUB_TRUST_CHANGED", /isn't connected to your hub at the moment/],
	["HUB_UNANSWERED", /didn't answer/],
	["HUB_UNREACHABLE", /didn't answer/],
	["STORE_CORRUPT", /can't use the keys/],
	["STORE_UNAVAILABLE", /can't use the keys/],
])("explains the unanswered question with %s in plain words", (code, words) => {
	expect(callFailureText(code)).toMatch(words);
	expect(callFailureText(code)).not.toContain(code);
});

it("explains any other code in general", () => {
	expect(GENERAL).toMatch(/couldn't ask your hub/);
	for (const code of ["NATIVE_CALL_FAILED", "SOMETHING_NEW", "constructor"])
		expect(callFailureText(code)).toBe(GENERAL);
});

it("takes only a fixed code from a failed native call", () => {
	expect(nativeCode(Object.assign(new Error("DYTEST"), { code: "HUB_UNREACHABLE" }))).toBe(
		"HUB_UNREACHABLE",
	);
	for (const error of [
		new Error("HUB_UNREACHABLE"),
		Object.assign(new Error("DYTEST"), { code: "a private path" }),
		{ code: "HUB_UNREACHABLE" },
		"HUB_UNREACHABLE",
		undefined,
	])
		expect(nativeCode(error)).toBeNull();
	for (const value of ["", "hub", `C${"X".repeat(64)}`, 7, ["HUB_UNREACHABLE"]])
		expect(asNativeCode(value)).toBeNull();
});

it("knows what a code says about the way to the hub", () => {
	for (const code of [
		"FORBIDDEN",
		"NOT_FOUND",
		"INVALID_REQUEST",
		"UNAVAILABLE",
		"HUB_EVENTS_REFUSED",
	])
		expect(wayToHub(code)).toBe("open");
	for (const code of ["HUB_OPERATION_FORBIDDEN", "HUB_REQUEST_INVALID", "NATIVE_CALL_ENDED"])
		expect(wayToHub(code)).toBe("unknown");
	for (const code of [
		null,
		"HUB_UNREACHABLE",
		"HUB_NOT_OPEN",
		"STORE_UNAVAILABLE",
		"NATIVE_CALL_FAILED",
	])
		expect(wayToHub(code)).toBe("lost");
});
