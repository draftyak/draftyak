import type { VectorFile } from "../../vectors.ts";
import { SNAPSHOT_IAT, SNAPSHOT_IDS } from "../snapshot.ts";
import type { ApiCase } from "./cases.ts";

const DAY = 86_400_000;
const waiting = {
	id: SNAPSHOT_IDS.op,
	state: "waiting",
	startedAt: SNAPSHOT_IAT,
	remainingMs: DAY - 1,
	lapsesAt: SNAPSHOT_IAT + 30 * DAY,
};
export const recoveryValues: Readonly<Record<string, unknown>> = {
	RecoveryStatus: { recovery: waiting },
	RecoveryCancelRequest: {},
	RecoveryCancelled: { cancelled: true },
};

export function recoveryCases(): ApiCase[] {
	const shown = (label: string, recovery: unknown, valid = false): ApiCase => ({
		id: `recovery-status-${label}`,
		action: "response",
		route: "recovery-status",
		value: { recovery },
		valid,
	});
	const cancel = (label: string, value: unknown, valid = false): ApiCase => ({
		id: `recovery-cancel-${label}`,
		action: "request",
		route: "recovery-cancel",
		value,
		valid,
	});
	const cancelled = (label: string, value: unknown, valid = false): ApiCase => ({
		id: `recovery-cancelled-${label}`,
		action: "response",
		route: "recovery-cancel",
		value,
		valid,
	});
	const { lapsesAt: _, ...endless } = waiting;
	return [
		shown("none", null, true),
		shown("whole-day-left", { ...waiting, remainingMs: DAY }, true),
		shown("ready", { ...waiting, state: "ready", remainingMs: 0 }, true),
		shown("ready-with-time-left", { ...waiting, state: "ready" }),
		shown("waiting-without-time-left", { ...waiting, remainingMs: 0 }),
		shown("more-than-a-day-left", { ...waiting, remainingMs: DAY + 1 }),
		shown("negative-time-left", { ...waiting, remainingMs: -1 }),
		shown("completed", { ...waiting, state: "completed", remainingMs: 0 }),
		shown("unknown-state", { ...waiting, state: "started" }),
		shown("lapsing-at-its-start", { ...waiting, lapsesAt: waiting.startedAt }),
		shown("without-lapse", endless),
		shown("start-null", { ...waiting, startedAt: null }),
		shown("negative-start", { ...waiting, startedAt: -1 }),
		shown("lapse-after-the-last-safe-time", { ...waiting, lapsesAt: 2 ** 53 }),
		shown("lower-case-id", { ...waiting, id: waiting.id.toLowerCase() }),
		shown("with-code", { ...waiting, code: "000000" }),
		shown("list", [waiting]),
		shown("false", false),
		{
			id: "recovery-status-without-member",
			action: "response",
			route: "recovery-status",
			value: {},
			valid: false,
		},
		cancel("with-id", { id: waiting.id }),
		cancel("with-pin", { pin: "123456" }),
		cancel("list", []),
		cancel("null", null),
		cancelled("nothing-to-stop", { cancelled: false }, true),
		cancelled("number", { cancelled: 1 }),
		cancelled("empty", {}),
	];
}

export const generate = (): VectorFile[] => [
	{
		path: "device-api/recovery.json",
		content: {
			format: "draftyak.vectors.device-api.v1",
			description:
				"The status of a recovery in progress and its cancellation. No route starts or completes one.",
			cases: recoveryCases(),
		},
	},
];
