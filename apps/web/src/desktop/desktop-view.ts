import type { DeviceStatus } from "@draftyak/protocol/device-api";
import type { SchedulingStatus } from "@draftyak/protocol/hub-runtime";
import type {
	AccountPage,
	GmailFlowStatus,
	MailboxRecord,
} from "../gmail-connection/gmail-records.ts";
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

export type DesktopScreen = "devices" | "accounts" | "plugins" | "security" | "audit" | "settings";
/** flow is this device's newest Gmail sign-in, also once it ended; null when it shows none. */
interface AccountsView {
	readonly screen: "accounts";
	readonly page: AccountPage;
	readonly flow: GmailFlowStatus | null;
	/** How current their mail is; null when the hub did not answer for it. */
	readonly mailboxes: readonly MailboxRecord[] | null;
}

export type DesktopView =
	| { readonly screen: "devices"; readonly page: DevicePage }
	| AccountsView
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
	return device.revoked || device.keyClass === "dev" || device.capabilities.length > 0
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

/** The hub has no way to disconnect a chat account yet. */
function accountReview({ page, flow }: AccountsView, rowId: string): DesktopReview | null {
	if (flow?.id === rowId)
		return flow.phase === "review" ? { kind: "account.connect", ids: [flow.accountId] } : null;
	const account = page.accounts.find((each) => each.account.id === rowId)?.account;
	return account?.channel !== "email" || account.status === "disconnecting"
		? null
		: { kind: "account.disconnect", ids: [account.id] };
}

export function showsRow(view: DesktopView | null, rowId: string): boolean {
	if (view?.screen === "devices") return view.page.devices.some(({ id }) => id === rowId);
	if (view?.screen === "accounts")
		return (
			view.flow?.id === rowId || view.page.accounts.some(({ account }) => account.id === rowId)
		);
	return view?.screen === "plugins" && view.list.plugins.some(({ id }) => id === rowId);
}

/** The review a shown row offers. A row that is not in this view offers none. */
export function reviewOf(view: DesktopView | null, rowId: string): DesktopReview | null {
	if (view?.screen === "devices") {
		const device = view.page.devices.find(({ id }) => id === rowId);
		return device === undefined ? null : deviceReview(device);
	}
	if (view?.screen === "accounts") return accountReview(view, rowId);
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
	return review.kind === "pair-confirm"
		? DESKTOP_CAPABILITIES.every((capability) => held.includes(capability))
		: held.includes("admin");
}
