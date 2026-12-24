import { PairingPayload } from "@draftyak/protocol/pairing";
import { Ulid } from "@draftyak/protocol/scalars";
import { AuthzError } from "../../authz/errors.ts";
import type { SqlReader } from "../../store/store.ts";
import type { AuthorityState } from "../devices.ts";
import { bindable, type DeviceBind, deviceBind, MAX_DEVICE_BINDS } from "./addresses.ts";

export interface DeviceListeners {
	readonly binds: readonly DeviceBind[];
	/** The advertisedAddresses setting; undefined until an admin sets it. */
	readonly advertised: readonly string[] | undefined;
}

const NONE: DeviceListeners = Object.freeze({ binds: Object.freeze([]), advertised: undefined });

/**
 * Where this authority epoch's admins let devices connect, besides the hub's own loopback address.
 * After a restore or a recovery nothing here applies until an admin chooses again.
 */
export function deviceListeners(db: SqlReader, state: AuthorityState): DeviceListeners {
	if (!state.bootstrapDone) return NONE;
	const rows = db.all<DeviceBind>(
		"SELECT id,address,port FROM main.device_listener_binds WHERE epoch=? ORDER BY id LIMIT ?",
		[state.epoch, MAX_DEVICE_BINDS + 1],
	);
	const setting = db.get<{ addresses: string }>(
		"SELECT addresses FROM main.device_listener_advertised WHERE singleton=1 AND epoch=?",
		[state.epoch],
	);
	const advertised = setting && PairingPayload.shape.addr.safeParse(JSON.parse(setting.addresses));
	if (
		rows.length > MAX_DEVICE_BINDS ||
		rows.some(({ id, address, port }) => !Ulid.safeParse(id).success || !bindable(address, port)) ||
		advertised?.success === false
	)
		throw new AuthzError("UNAVAILABLE");
	return Object.freeze({
		binds: Object.freeze(rows.map(({ id, address, port }) => deviceBind(id, address, port))),
		advertised: advertised && Object.freeze(advertised.data),
	});
}
