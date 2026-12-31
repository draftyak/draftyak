import { decodePairingPayload } from "@draftyak/protocol/pairing";
import { plainRecord } from "../authz/decide.ts";
import { AuthzError } from "../authz/errors.ts";
import { DeviceRecoveryError } from "../identity/device-recovery/index.ts";
import { PinError } from "../identity/pin.ts";
import {
	type ControlChannel,
	ControlChannelError,
	controlRefusal,
	openControlChannel,
} from "../kernel/control.ts";
import {
	assertHubSessionAdmission,
	type HubSession,
	nativeDeviceAuthority,
	nativeHubControl,
} from "./session.ts";

export interface HubControlOptions {
	/** The release that `draftyak status` names. */
	readonly version: string;
}

class ControlRefusal extends Error {
	readonly code: "HUB_LOCKED" | "OUTBOX_UNKNOWN";
	constructor(code: "HUB_LOCKED" | "OUTBOX_UNKNOWN") {
		super(code);
		this.code = code;
	}
}

interface ControlCommand {
	readonly fields: readonly string[];
	/** Fields that a request may leave out. */
	readonly optional: readonly string[];
	readonly run: (session: HubSession, input: Readonly<Record<string, string>>) => unknown;
}
function command<Field extends string>(
	fields: readonly Field[],
	run: (session: HubSession, input: Readonly<Record<Field, string>>) => unknown,
	optional: readonly string[] = [],
): ControlCommand {
	return { fields, optional, run };
}

/** What a new device needs to pair. The code holds the window's secret and goes nowhere else. */
async function openRecoveryWindow(session: HubSession, onHub: boolean): Promise<object> {
	const { pairingCode } = await nativeDeviceAuthority(session).recovery.openWindow({ onHub });
	const { addr, exp } = decodePairingPayload(pairingCode, 0);
	return {
		pairingCode,
		hubId: session.hubId,
		expiresAt: exp,
		/** Nobody has added an address that another device could reach. */
		onHubOnly: addr.every((address) => address.startsWith("127.")),
	};
}

// The services behind these decide every right. None of the commands takes a preset, so no request
// can ask for approval or admin rights.
const COMMANDS: ReadonlyMap<string, ControlCommand> = new Map([
	[
		"outbox.cancel",
		command(["outbox"], (session, { outbox }) => {
			const result = nativeHubControl(session).cancelOutbox(outbox);
			if (!result) throw new ControlRefusal("OUTBOX_UNKNOWN");
			return { cancelled: result.cancelled, state: result.record.state };
		}),
	],
	["device.list", command([], (session) => nativeDeviceAuthority(session).confirmation.list())],
	[
		"device.pending",
		command(["device"], (session, { device }) =>
			nativeDeviceAuthority(session).confirmation.pending(device),
		),
	],
	[
		"device.confirm",
		command(["device", "sas", "pin"], (session, input) =>
			nativeDeviceAuthority(session).confirmation.confirmFromCli(input),
		),
	],
	[
		"device.revoke",
		command(["device"], (session, { device }) =>
			nativeDeviceAuthority(session).revocation.revokeFromCli(device),
		),
	],
	[
		"recovery.start",
		command(
			["code"],
			(session, { code, device }: { readonly code: string; readonly device?: string }) =>
				nativeDeviceAuthority(session).recovery.start(code, device),
			["device"],
		),
	],
	["recovery.pair", command([], (session) => openRecoveryWindow(session, false))],
	["recovery.pair-here", command([], (session) => openRecoveryWindow(session, true))],
	[
		"recovery.cancel",
		command([], (session) => ({
			cancelled: nativeDeviceAuthority(session).recovery.cancelFromCli(),
		})),
	],
	[
		"recovery.complete",
		command(["code", "device", "sas"], (session, input) =>
			nativeDeviceAuthority(session).recovery.complete(input),
		),
	],
]);

function isLocked(session: HubSession): boolean {
	try {
		assertHubSessionAdmission(session);
		return false;
	} catch {
		return true;
	}
}

/** Only our own errors carry a fixed code; any other could hold a path or private text. */
function codeOf(error: unknown): string {
	for (const known of [ControlRefusal, AuthzError, PinError, DeviceRecoveryError])
		if (error instanceof known) return error.code;
	return "UNAVAILABLE";
}

/**
 * Lets the person at the hub's own computer act when the desktop app can't: `draftyak` in a
 * terminal talks to this. Open it once the session is open and close it before the session closes.
 * Rejects with a ControlChannelError or, without an open session, with a HubSessionError.
 */
export async function openHubControl(
	session: HubSession,
	options: HubControlOptions,
): Promise<ControlChannel> {
	const version = plainRecord(options, ["version"])?.version;
	if (typeof version !== "string" || !/^[0-9][0-9A-Za-z.+-]{0,63}$/.test(version))
		throw new ControlChannelError("CONTROL_OPTIONS");
	const { runPath, clock } = nativeHubControl(session);
	/** Content-free, and the one answer a locked hub gives. */
	const status = command([], () => {
		const locked = isLocked(session);
		const recovery = locked ? undefined : nativeDeviceAuthority(session).recovery.statusFromCli();
		return { locked, version, recovery: recovery ?? null };
	});
	const answer = async (raw: unknown): Promise<object> => {
		const request = plainRecord(raw, ["v", "command", "input"]);
		const name = request?.v === 1 && typeof request.command === "string" ? request.command : "";
		const asked = name === "status" ? status : COMMANDS.get(name);
		const input = asked && plainRecord(request?.input, asked.fields, asked.optional);
		if (!input || Object.values(input).some((value) => typeof value !== "string"))
			return controlRefusal("REQUEST_REFUSED");
		try {
			if (asked !== status && isLocked(session)) throw new ControlRefusal("HUB_LOCKED");
			const result = await asked.run(session, input as Record<string, string>);
			return { v: 1, ok: true, result };
		} catch (error) {
			return controlRefusal(codeOf(error));
		}
	};
	return openControlChannel({ runPath, clock, answer });
}
