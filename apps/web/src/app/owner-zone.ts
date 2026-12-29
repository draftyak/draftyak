import { OwnerSettings } from "@draftyak/protocol/entities/settings";
import { useSyncExternalStore } from "react";
import type { ApplicationController } from "./application-controller.ts";

/** The time zone that the owner has saved, null while it isn't known. */
export function useOwnerZone({
	ownerSettings,
}: Pick<ApplicationController, "ownerSettings">): string | null {
	const settings = useSyncExternalStore(ownerSettings.subscribe, ownerSettings.getSnapshot);
	if (settings.status !== "ready") return null;
	return OwnerSettings.safeParse(settings.editor.value).data?.zone ?? null;
}
