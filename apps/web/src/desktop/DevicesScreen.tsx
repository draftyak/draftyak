import type { KeyClass } from "@draftyak/protocol/entities/device";
import type { ReactElement } from "react";
import { displayTime } from "../inbox/presentation.ts";
import { Capabilities, Fact, ReviewAction } from "./DesktopParts.tsx";
import type { DesktopSnapshot } from "./desktop-controller.ts";
import type { DevicePage, DeviceRecord } from "./desktop-records.ts";

export interface DevicesScreenProps {
	readonly snapshot: DesktopSnapshot;
	readonly page: DevicePage;
}

const KEY_CLASSES: Readonly<Record<KeyClass, string>> = {
	keyring: "In the system's credential store",
	dev: "Test keys, which release builds refuse",
};

// Joiners and variation selectors shape emoji and some scripts, so names keep those.
const HIDDEN =
	/(?![\p{Join_Control}\p{Variation_Selector}])[\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

const BLANK = /^[\s\u2800\p{Join_Control}\p{Variation_Selector}]*$/u;

/** The hub refuses a name with hidden characters; one that has them all the same shows them. */
function deviceName(name: string): string {
	const shown = name.replace(HIDDEN, (character) => {
		const point = character.codePointAt(0) ?? 0;
		return `[U+${point.toString(16).toUpperCase().padStart(4, "0")}]`;
	});
	return BLANK.test(shown) ? "Unnamed device" : shown;
}

function deviceState({ capabilities, confirmedEpoch, keyClass, revoked }: DeviceRecord): string {
	if (revoked) return "Revoked. It has no access.";
	if (keyClass === "dev") return "It has test keys, so it has no access.";
	if (capabilities.length > 0) return "Confirmed.";
	return confirmedEpoch === null
		? "Not confirmed yet. It has no access."
		: "It was confirmed before the hub came back from a backup. It has no access until it is paired again.";
}

function DeviceRow({
	device,
	snapshot,
}: {
	readonly device: DeviceRecord;
	readonly snapshot: DesktopSnapshot;
}): ReactElement {
	const name = deviceName(device.name);
	const paired = displayTime(device.pairedAt);
	return (
		<li>
			<h3>
				<bdi>{name}</bdi>
			</h3>
			<p>
				{/* Not in the heading: a device chooses its own name. */}
				{device.id === snapshot.access?.deviceId && "This is the device you are using. "}
				{deviceState(device)}
			</p>
			<dl>
				<Fact term="May do now">
					<Capabilities held={device.capabilities} />
				</Fact>
				<Fact term="Private keys">
					{device.keyClass === null ? "Not reported" : KEY_CLASSES[device.keyClass]}
				</Fact>
				<Fact term="Paired">
					<time dateTime={paired.dateTime ?? undefined}>{paired.text}</time>
				</Fact>
			</dl>
			<details>
				<summary>Id and public keys</summary>
				<dl>
					<Fact term="Device id">
						<code>{device.id}</code>
					</Fact>
					<Fact term="Transport key SHA-256">
						<code>{device.spkiSha256}</code>
					</Fact>
					<Fact term="Approval key">
						<code>{device.approvalKey}</code>
					</Fact>
				</dl>
			</details>
			<ReviewAction snapshot={snapshot} rowId={device.id}>
				Review <bdi>{name}</bdi>
			</ReviewAction>
		</li>
	);
}

export function DevicesScreen({ snapshot, page }: DevicesScreenProps): ReactElement {
	if (page.devices.length === 0) return <p>No devices on this page.</p>;
	return (
		<ul className="desktop-screens__rows">
			{page.devices.map((device) => (
				<DeviceRow key={device.id} device={device} snapshot={snapshot} />
			))}
		</ul>
	);
}
