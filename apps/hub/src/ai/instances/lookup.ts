import type { Ulid } from "@draftyak/protocol/scalars";

/**
 * Finds an AI instance by id. A throw means that the hub can't tell now. A module treats it as no
 * instance, just like undefined.
 */
export type InstanceLookup = (
	instance: Ulid,
) => { readonly name: string; readonly auth: unknown } | undefined;
