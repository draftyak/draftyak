import type { DeviceStatus } from "@draftyak/protocol/device-api";
import type { SchedulingStatus } from "@draftyak/protocol/hub-runtime";
import type { OwnerSettingsState } from "../settings/settings-state.ts";
import type { DesktopReview } from "./desktop-bridge.ts";
import {
	type AuditPage,
	DESKTOP_CAPABILITIES,
	type DevicePage,
	type DeviceRecord,
	type PluginList,
	type PluginRecord,
} from "./desktop-records.ts";

export type DesktopScreen = "devices" | "plugins" | "security" | "audit" | "settings";

export type DesktopView =
	| { readonly screen: "devices"; readonly page: DevicePage }
	| { readonly screen: "plugins"; readonly list: PluginList }
	/** scheduling is null when the hub did not answer for it. */
	| { readonly screen: "security"; readonly scheduling: SchedulingStatus | null }
	| { readonly screen: "audit"; readonly page: AuditPage }
	| { readonly screen: "settings"; readonly settings: OwnerSettingsState };

/** The same device, epoch and rights: anything read under another access is dropped. */
export function sameAccess(left: DeviceStatus, right: DeviceStatus): boolean {
	return (
		left.deviceId === right.deviceId &&
		left.epoch === right.epoch &&
		left.capabilities.join() === right.capabilities.join()
	);
}

export function deviceReview(device: DeviceRecord): DesktopReview | null {
	// One from before a restore has to be paired again first. The hub then knows it as a new device.
	return device.revoked || device.keyClass === "dev" || device.confirmedEpoch !== null
		? null
		: { kind: "pair-confirm", ids: [device.id], preset: "desktop" };
}

export function pluginReview({ id, versionId, candidate }: PluginRecord): DesktopReview | null {
	if (candidate === null) return null;
	return {
		kind: candidate.versionId === versionId ? "plugin.install" : "plugin.upgrade",
		ids: [id, candidate.versionId],
	};
}

export function showsRow(view: DesktopView | null, rowId: string): boolean {
	if (view?.screen === "devices") return view.page.devices.some(({ id }) => id === rowId);
	return view?.screen === "plugins" && view.list.plugins.some(({ id }) => id === rowId);
}

/** The review a shown row offers. A row that is not in this view offers none. */
export function reviewOf(view: DesktopView | null, rowId: string): DesktopReview | null {
	if (view?.screen === "devices") {
		const device = view.page.devices.find(({ id }) => id === rowId);
		return device === undefined ? null : deviceReview(device);
	}
	if (view?.screen === "plugins") {
		const plugin = view.list.plugins.find(({ id }) => id === rowId);
		return plugin === undefined ? null : pluginReview(plugin);
	}
	return null;
}

export function sameReview(left: DesktopReview, right: DesktopReview | null): boolean {
	return left.kind === right?.kind && left.ids.join() === right.ids.join();
}

/** Hides a review the hub would refuse; the hub still decides. No device confirms beyond itself. */
export function mayReview(access: DeviceStatus | null, review: DesktopReview): boolean {
	const held = access?.capabilities ?? [];
	if (review.kind === "device-revocation")
		return held.includes("approve") && held.includes("admin");
	return review.kind === "pair-confirm"
		? DESKTOP_CAPABILITIES.every((capability) => held.includes(capability))
		: held.includes(review.kind === "send" ? "approve" : "admin");
}
