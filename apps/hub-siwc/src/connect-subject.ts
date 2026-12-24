import type { HubMode } from "@draftyak/protocol/hub-runtime";
import { DisplayName } from "@draftyak/protocol/pairing";
import { Ulid } from "@draftyak/protocol/scalars";
import type { DeviceFacts } from "../../hub/src/index.ts";
import type { SiwcInstances } from "./instance-gate.ts";
import type { SiwcInstanceFacts } from "./signin.ts";

// What the approval window shows for a sign-in (M1.29's connect subject). The hub's subject hook
// calls a builder when a device asks; when one throws, the hub keeps no record of the op.

export type SiwcSubjectCode = "NOT_FOUND" | "FORBIDDEN" | "UNAVAILABLE";

/** A refused review: the hub answers `code`. */
export class SiwcSubjectRefused extends Error {
	override name = "SiwcSubjectRefused";
	readonly code: SiwcSubjectCode;
	constructor(code: SiwcSubjectCode) {
		super(`review subject refused: ${code}`);
		this.code = code;
	}
}

export interface SiwcSubjectPorts {
	readonly instances: SiwcInstances;
	/** The sign-in's `facts`: the saved account and whether the next sign-in turns plan usage on. */
	readonly facts: (instance: string) => SiwcInstanceFacts | undefined;
}

export type SiwcAskingDevice = Pick<
	DeviceFacts,
	"revoked" | "window" | "pairedEpoch" | "confirmedEpoch" | "epoch"
>;

export interface SiwcConnectSubjectPorts extends SiwcSubjectPorts {
	readonly mode: HubMode;
	/** A paired device's facts as the hub's device registry holds them now. */
	readonly device: (id: string) => SiwcAskingDevice | undefined;
}

export interface SiwcConnectSubject {
	readonly instance: string;
	readonly name: string;
	readonly flow: "hub";
	readonly enablePlan: boolean;
	readonly account: string | null;
}

export type SiwcSubjectBuilder<Subject> = (
	ids: readonly string[],
	asked: { readonly device: string },
) => Subject;

const isUlid = (value: unknown): value is string => Ulid.safeParse(value).success;

function read<T>(port: () => T): T {
	try {
		return port();
	} catch {
		throw new SiwcSubjectRefused("UNAVAILABLE");
	}
}

/** The one sign-in instance that `ids` names, with what the hub saved for it. */
export function siwcReviewed(
	ports: SiwcSubjectPorts,
	ids: readonly string[],
): SiwcInstanceFacts & { readonly instance: string; readonly name: string } {
	const instance = ids[0];
	const info =
		ids.length === 1 && isUlid(instance)
			? read(() => ports.instances.describe(instance))
			: undefined;
	if (instance === undefined || info === undefined) throw new SiwcSubjectRefused("NOT_FOUND");
	const facts = read(() => ports.facts(instance));
	if (facts === undefined || !DisplayName.safeParse(info.name).success)
		throw new SiwcSubjectRefused("UNAVAILABLE");
	return { instance, name: info.name, account: facts.account, enablePlan: facts.enablePlan };
}

// The desktop app that runs this hub: the device that bootstrapped it in the current epoch. An
// app of an epoch before a restore may sit on another computer.
const ownApp = (device: SiwcAskingDevice | undefined): boolean =>
	device !== undefined &&
	!device.revoked &&
	device.window === "sidecar" &&
	device.pairedEpoch === device.epoch &&
	device.confirmedEpoch === device.epoch;

/**
 * The sign-in's browser must share the hub's computer, so only a sidecar hub's own app may ask.
 * Every other device is refused before the instance is looked up.
 */
export function siwcConnectSubject(
	ports: SiwcConnectSubjectPorts,
): SiwcSubjectBuilder<SiwcConnectSubject> {
	return (ids, { device }) => {
		if (ports.mode !== "sidecar" || !ownApp(read(() => ports.device(device))))
			throw new SiwcSubjectRefused("FORBIDDEN");
		const { instance, name, enablePlan, account } = siwcReviewed(ports, ids);
		return Object.freeze({ instance, name, flow: "hub", enablePlan, account });
	};
}
