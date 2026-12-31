import type { Ulid } from "@draftyak/protocol/scalars";

/**
 * Finds an AI instance by id. A throw means that the hub can't tell now. Only a request for a draft
 * or a view may treat it as no instance, just like undefined. What runs before a removal may not:
 * see InstanceLifecycleRegistrar.
 */
export type InstanceLookup = (
	instance: Ulid,
) => { readonly name: string; readonly auth: unknown } | undefined;
