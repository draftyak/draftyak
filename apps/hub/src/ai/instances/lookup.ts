import type { Ulid } from "@draftyak/protocol/scalars";

/** Finds an AI instance by id. A caller treats a throw as no instance, just like undefined. */
export type InstanceLookup = (
	instance: Ulid,
) => { readonly name: string; readonly auth: unknown } | undefined;

/** The lookup of a hub that stores no AI instances. */
export const noInstances: InstanceLookup = () => undefined;
