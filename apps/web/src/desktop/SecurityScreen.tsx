import type { DeviceStatus } from "@draftyak/protocol/device-api";
import type { SchedulingStatus } from "@draftyak/protocol/hub-runtime";
import type { ReactElement } from "react";
import { BackupCard } from "../recovery/BackupCard.tsx";
import type { BackupController } from "../recovery/backup-controller.ts";
import { Capabilities, Fact } from "./DesktopParts.tsx";

export interface SecurityScreenProps {
	readonly access: DeviceStatus;
	/** null when the hub did not report it. */
	readonly scheduling: SchedulingStatus | null;
	/** null where no native app could save a backup. */
	readonly backup: BackupController | null;
}

function hubFacts(scheduling: SchedulingStatus | null): ReactElement {
	if (scheduling === null) return <Fact term="How it runs">Not reported</Fact>;
	return (
		<>
			<Fact term="How it runs">
				{scheduling.mode === "sidecar"
					? "Inside this app, so it stops when the app quits"
					: "As a service of its own"}
			</Fact>
			<Fact term="Scheduled sends">
				{scheduling.scheduler === "running" ? "Running" : "Unavailable"}
			</Fact>
			<Fact term="Sync">{scheduling.syncPaused ? "Paused" : "On"}</Fact>
		</>
	);
}

export function SecurityScreen({ access, scheduling, backup }: SecurityScreenProps): ReactElement {
	return (
		<>
			{access.testUpstreams && (
				<p className="desktop-screens__test-mode">
					<strong>Test mode is on.</strong> This hub talks to test services, not to real accounts.
				</p>
			)}
			<h3>This device</h3>
			<dl>
				<Fact term="Confirmed">
					{access.confirmed ? "Yes" : "No. It has no access until it is confirmed."}
				</Fact>
				<Fact term="May do now">
					<Capabilities held={access.capabilities} />
				</Fact>
				<Fact term="Device id">
					<code>{access.deviceId}</code>
				</Fact>
			</dl>
			<h3>This hub</h3>
			<dl>
				<Fact term="Services it talks to">
					{access.testUpstreams ? "Test services" : "Real services"}
				</Fact>
				<Fact term="Epoch">{access.epoch}</Fact>
				{hubFacts(scheduling)}
			</dl>
			{backup !== null && access.confirmed && (
				<>
					<h3>Backup</h3>
					{access.capabilities.includes("admin") ? (
						<BackupCard controller={backup} />
					) : (
						<p>Back up your hub on a device that may change hub settings.</p>
					)}
				</>
			)}
		</>
	);
}
