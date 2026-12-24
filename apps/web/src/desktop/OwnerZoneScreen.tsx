import { OwnerSettings } from "@draftyak/protocol/entities/settings";
import { type ReactElement, useId, useState } from "react";
import type { OwnerSettingsState } from "../settings/settings-state.ts";

export interface OwnerZoneScreenProps {
	readonly settings: OwnerSettingsState;
	/** Whether this device holds the right to change hub settings. */
	readonly mayChange: boolean;
}

function timeZones(saved: string): readonly string[] {
	let known: readonly string[] = [];
	try {
		known = Intl.supportedValuesOf("timeZone");
	} catch {
		// The saved zone and UTC still work.
	}
	return [...new Set([...known, "UTC", saved])].sort();
}

/** The owner's time zone. Everything else in the owner settings is sent back as it was read. */
export function OwnerZoneScreen({ settings, mayChange }: OwnerZoneScreenProps): ReactElement {
	const zoneId = useId();
	// A choice belongs to the saved zone it was made over, so another saved zone replaces it.
	const [choice, setChoice] = useState({ over: "", zone: "" });
	const [sent, setSent] = useState<{ readonly zone: string; readonly version: number } | null>(
		null,
	);
	if (settings.status === "loading") return <p>The time zone is being read again.</p>;
	const saved =
		settings.status === "error" ? undefined : OwnerSettings.safeParse(settings.editor.value).data;
	if (settings.status === "error" || saved === undefined) {
		return (
			<p role="alert">The hub did not confirm the time zone. Refresh to see which one is saved.</p>
		);
	}
	const { editor, submission, submissionVersion: version = 0 } = settings;
	const first = settings.status === "setup";
	const zone = choice.over === saved.zone ? choice.zone : saved.zone;

	function save(): void {
		if (editor.disabled || saved === undefined) return;
		setSent({ zone, version });
		if (first || zone !== saved.zone) editor.onEdit({ zone, workingHours: saved.workingHours });
	}

	function note(): string {
		if (submission === "pending") return "Saving the time zone.";
		if (sent === null) return "";
		// A save without an answer may still have worked, which only the zone read since can tell.
		return !first && (version > sent.version || sent.zone === saved?.zone)
			? "Time zone saved."
			: "The time zone was not saved.";
	}

	return (
		<>
			<p>
				{first ? (
					"No time zone is saved yet."
				) : (
					<>
						Saved time zone: <strong>{saved.zone}</strong>
					</>
				)}
			</p>
			<p>Scheduled sends use this time zone.</p>
			{mayChange ? (
				<div className="desktop-screens__editor">
					<label htmlFor={zoneId}>Owner time zone</label>
					<select
						id={zoneId}
						value={zone}
						onChange={(event) => {
							setChoice({ over: saved.zone, zone: event.currentTarget.value });
							setSent(null);
						}}
					>
						{timeZones(saved.zone).map((name) => (
							<option key={name} value={name}>
								{name}
							</option>
						))}
					</select>
					<button type="button" aria-disabled={editor.disabled} onClick={save}>
						Save time zone
					</button>
					<p role="status">{note()}</p>
				</div>
			) : (
				<p>Change it on a device that may change hub settings.</p>
			)}
		</>
	);
}
