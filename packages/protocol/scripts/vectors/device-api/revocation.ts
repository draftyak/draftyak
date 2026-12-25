import type { VectorFile } from "../../vectors.ts";
import { SNAPSHOT_IDS } from "../snapshot.ts";
import type { ApiCase } from "./cases.ts";

const request = { device: SNAPSHOT_IDS.candidate, pin: "123456" };
const answer = { revoked: true, reapproval: 3 };
export const revocationValues: Readonly<Record<string, unknown>> = {
	DeviceRevocationRequest: request,
	DeviceRevocation: answer,
};

export function revocationCases(): ApiCase[] {
	const sent = (label: string, value: unknown, valid = false): ApiCase => ({
		id: `revocation-request-${label}`,
		action: "request",
		route: "device-revocation",
		value,
		valid,
	});
	const answered = (label: string, value: unknown, valid = false): ApiCase => ({
		id: `revocation-answer-${label}`,
		action: "response",
		route: "device-revocation",
		value,
		valid,
	});
	return [
		sent("without-pin", { device: request.device }),
		sent("null-pin", { ...request, pin: null }),
		sent("number-pin", { ...request, pin: 123456 }),
		sent("empty-pin", { ...request, pin: "" }),
		sent("without-device", { pin: request.pin }),
		sent("lower-case-device", { ...request, device: request.device.toLowerCase() }),
		sent("device-list", { ...request, device: [request.device] }),
		sent("two-devices", { ...request, devices: [SNAPSHOT_IDS.device] }),
		sent("signature", { ...request, signature: Buffer.alloc(64).toString("base64url") }),
		{
			id: "revocation-request-duplicate-device",
			action: "request",
			route: "device-revocation",
			receivedHex: Buffer.from(
				`{"device":"${SNAPSHOT_IDS.device}","device":"${request.device}","pin":"${request.pin}"}`,
			).toString("hex"),
			valid: false,
		},
		answered("no-messages", { revoked: true, reapproval: 0 }, true),
		answered("revoked-before", { revoked: false, reapproval: 0 }, true),
		answered("revoked-before-with-messages", { revoked: false, reapproval: 1 }),
		answered("negative-count", { ...answer, reapproval: -1 }),
		answered("fraction", { ...answer, reapproval: 1.5 }),
		answered("largest-count", { ...answer, reapproval: Number.MAX_SAFE_INTEGER }, true),
		answered("unsafe-count", { ...answer, reapproval: 2 ** 53 }),
		answered("without-count", { revoked: true }),
		answered("text-flag", { ...answer, revoked: "true" }),
	];
}

export const generate = (): VectorFile[] => [
	{
		path: "device-api/revocation.json",
		content: {
			format: "draftyak.vectors.device-api.v1",
			description:
				"Revoking one device: the request with its PIN and the answer with the number of messages that need approval again.",
			cases: revocationCases(),
		},
	},
];
