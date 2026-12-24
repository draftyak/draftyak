import type { DeviceStatus } from "@draftyak/protocol/device-api";
import type { AuditEvent } from "@draftyak/protocol/entities/audit";
import type { OwnerSettings } from "@draftyak/protocol/entities/settings";
import type {
	DesktopBridge,
	DesktopCall,
	DesktopReply,
	DesktopReview,
} from "../../src/desktop/desktop-bridge.ts";
import type {
	AuditPage,
	DevicePage,
	DeviceRecord,
	PluginList,
	PluginRecord,
} from "../../src/desktop/desktop-records.ts";

export const id = (value: number): string => String(value).padStart(26, "0");
export const digest = (value: number): string => value.toString(16).padStart(64, "0");
export const THIS_DEVICE: string = id(1);

export const status: DeviceStatus = {
	deviceId: THIS_DEVICE,
	epoch: 4,
	confirmed: true,
	capabilities: ["read", "draft", "organize", "approve", "admin"],
	testUpstreams: false,
};
export const scheduling = { mode: "sidecar", scheduler: "running", syncPaused: false } as const;
export const settings: OwnerSettings = {
	zone: "America/Chicago",
	workingHours: { days: ["mon"], start: "09:00", end: "17:00" },
};

export function device(value: number, changes: Partial<DeviceRecord> = {}): DeviceRecord {
	return {
		id: id(value),
		name: `dytest-desktop-${value}`,
		keyClass: "keyring",
		capabilities: ["read", "draft", "organize", "approve", "admin"],
		confirmedEpoch: 4,
		revoked: false,
		pairedAt: 1_750_000_000_000 + value,
		spkiSha256: digest(value),
		approvalKey: `MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE${"A".repeat(86)}`,
		...changes,
	};
}
export function devicePage(
	devices: readonly DeviceRecord[],
	nextId: string | null = null,
): DevicePage {
	return { epoch: 4, devices, nextId };
}

export function plugin(changes: Partial<PluginRecord> = {}): PluginRecord {
	return {
		id: id(40),
		pluginId: "channel-gmail",
		kind: "channel",
		versionId: id(41),
		version: "1.2.3",
		state: "staged",
		trust: "first-party",
		runtime: "node",
		isolation: "standard",
		dataClasses: ["gmail.metadata", "gmail.content"],
		egress: {
			profile: "gmail-v1",
			hosts: ["gmail.example.test", "www.example.test"],
			access: ["read", "organize", "send"],
		},
		digests: {
			package: `sha512-${"A".repeat(86)}==`,
			manifest: digest(10),
			egress: digest(11),
			send: digest(12),
			surface: null,
		},
		candidate: null,
		...changes,
	};
}
export const pluginList = (...plugins: readonly PluginRecord[]): PluginList => ({ plugins });

export function auditEvent(value: number, changes: Partial<AuditEvent> = {}): AuditEvent {
	return {
		id: id(value),
		at: 1_750_000_000_000 + value,
		action: "pin.failed",
		actor: { kind: "device", id: THIS_DEVICE },
		refs: { device: id(2) },
		...changes,
	};
}
export function auditPage(events: readonly AuditEvent[], nextId: string | null = null): AuditPage {
	return { events, nextId };
}

export function reply(value: unknown, code = 200): DesktopReply {
	return { status: code, body: new TextEncoder().encode(JSON.stringify(value)) };
}

export interface NativeCall {
	readonly call: DesktopCall;
	readonly signal: AbortSignal;
}
export interface NativeStream {
	readonly after: string | null;
	readonly signal: AbortSignal;
	readonly send: (frame: unknown) => void;
	readonly end: () => void;
}
/** Stands in for the native app: it records what the page asked for and answers from a table. */
export interface FakeBridge extends DesktopBridge {
	readonly calls: NativeCall[];
	readonly reviews: DesktopReview[];
	readonly streams: NativeStream[];
	closes: number;
	answer: (call: DesktopCall, signal: AbortSignal) => DesktopReply | Promise<DesktopReply>;
	review: (review: DesktopReview, signal: AbortSignal) => string | Promise<string>;
}
export function fakeBridge(
	answer: FakeBridge["answer"] = () => reply({ code: "UNAVAILABLE" }, 503),
): FakeBridge {
	const bridge: FakeBridge = {
		calls: [],
		reviews: [],
		streams: [],
		closes: 0,
		answer,
		review: () => "opened",
		async request(call, signal) {
			bridge.calls.push({ call, signal });
			return bridge.answer(call, signal);
		},
		subscribe(after, signal, receive) {
			return new Promise<void>((resolve) => {
				bridge.streams.push({
					after,
					signal,
					send: (frame) => receive(typeof frame === "string" ? frame : JSON.stringify(frame)),
					end: resolve,
				});
				signal.addEventListener("abort", () => resolve(), { once: true });
			});
		},
		async openReview(review, signal) {
			bridge.reviews.push(review);
			return bridge.review(review, signal);
		},
		async close() {
			bridge.closes += 1;
		},
	};
	return bridge;
}
