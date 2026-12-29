import { ATTACHMENT_MAX_BYTES, ATTACHMENT_PART_BYTES } from "@draftyak/protocol/device-api";
import { expect, it } from "vitest";
import {
	encodeMessageDeviceResult,
	readMessageDeviceRequest,
} from "../../src/api/device/message-routes.ts";

const body = {
	messageId: "01JAZ3W3B6Q8M2V0G5T9K4X7RH",
	sha256: "ab".repeat(32),
	offset: ATTACHMENT_PART_BYTES,
};
const read = (value: unknown) =>
	readMessageDeviceRequest(
		"attachment-part",
		Buffer.from(typeof value === "string" ? value : JSON.stringify(value)),
	);

it("reads a request for a part only as its contract writes it", () => {
	const request = read(body);
	expect(request).toEqual({ route: "attachment-part", body });
	expect([request, request?.body].every(Object.isFrozen)).toBe(true);
	for (const other of [
		"",
		"not json",
		[body],
		{ ...body, extra: 1 },
		{ ...body, messageId: "not-an-id" },
		{ ...body, sha256: "AB".repeat(32) },
		{ ...body, offset: 1 },
		{ ...body, offset: ATTACHMENT_PART_BYTES - 1 },
		{ ...body, offset: -ATTACHMENT_PART_BYTES },
		{ ...body, offset: ATTACHMENT_MAX_BYTES },
		`{"messageId":"${body.messageId}","offset":0,"offset":0,"sha256":"${body.sha256}"}`,
	])
		expect(read(other), JSON.stringify(other)).toBeUndefined();
});

it("sends an answer only about the very part that was asked for", () => {
	const request = read(body);
	if (!request) throw new Error("The request was refused");
	const answer = { ...body, data: "RFlURVNU" };
	const encoded = encodeMessageDeviceResult(request, answer);
	expect(JSON.parse(String(encoded))).toEqual(answer);
	for (const other of [
		undefined,
		{ ...answer, messageId: "01JAZ3W3B6Q8M2V0G5T9K4X7RJ" },
		{ ...answer, sha256: "cd".repeat(32) },
		{ ...answer, offset: 0 },
		{ ...answer, data: "RFlURVNU=" },
		{ ...answer, filename: "dytest.bin" },
		body,
	])
		expect(encodeMessageDeviceResult(request, other), JSON.stringify(other)).toBeUndefined();
});
