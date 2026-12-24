import type { Account } from "@draftyak/protocol/entities/account";
import type { SchedulingStatus } from "@draftyak/protocol/hub-runtime";
import type { ScheduleAt } from "@draftyak/protocol/snapshot";
import { type ReactElement, type ReactNode, useId, useState, useSyncExternalStore } from "react";
import { ScheduleTimeField, type ScheduleTimeSelection } from "../scheduling/ScheduleTimeField.tsx";
import type { OwnerSettingsEdit } from "../settings/OwnerSettingsField.tsx";
import type { SchedulingNoticeController } from "./notice-controller.ts";
import { AvailabilityLine, SchedulingNotice } from "./SchedulingNotice.tsx";
import { SendTimeText, useDisplayClock } from "./SendTimeText.tsx";
import {
	LATENESS_LABELS,
	type LatenessSec,
	type ScheduleProblem,
	scheduleAt,
	schedulePresets,
	scheduleProblem,
} from "./schedule-options.ts";
import "./desktop-scheduling.css";

export interface ScheduleSendFormProps {
	readonly settings: OwnerSettingsEdit;
	readonly scheduling: SchedulingStatus | null;
	readonly notice: SchedulingNoticeController;
	readonly accountMode: Account["mode"];
	/** A message that starts a conversation has no earlier exchange to watch for replies. */
	readonly isReply: boolean;
	readonly initial?: Pick<ScheduleAt, "latenessSec" | "holdIfNewInbound">;
	readonly disabled?: boolean;
	readonly children?: ReactNode;
	/** The owner's chosen time. It has no effect until the send is approved with the PIN. */
	readonly onRequestApproval: (schedule: ScheduleAt) => void;
	readonly onBack?: () => void;
}

const PROBLEMS: Readonly<Record<ScheduleProblem | "no_time", string>> = {
	no_time: "Choose a time first.",
	too_soon: "Choose a time at least one minute from now.",
	too_far: "Choose a time within the next 30 days.",
};

export function ScheduleSendForm({
	settings,
	scheduling,
	notice,
	accountMode,
	isReply,
	initial,
	disabled = false,
	children,
	onRequestApproval,
	onBack,
}: ScheduleSendFormProps): ReactElement {
	const id = useId();
	const now = useDisplayClock();
	const { status } = useSyncExternalStore(notice.subscribe, notice.getSnapshot);
	const [time, setTime] = useState<ScheduleTimeSelection | null>(null);
	const [preset, setPreset] = useState<string | null>(null);
	const [customVersion, setCustomVersion] = useState(0);
	const [latenessSec, setLatenessSec] = useState<LatenessSec>(initial?.latenessSec ?? 3600);
	const [holdIfReply, setHoldIfReply] = useState(initial?.holdIfNewInbound ?? true);
	const [problem, setProblem] = useState<ScheduleProblem | "no_time" | null>(null);
	const mustRead = scheduling?.mode !== "service" && status !== "acknowledged";
	const chosen = time !== null && time.zone === settings.zone ? time : null;

	function choose(next: ScheduleTimeSelection | null, label: string | null): void {
		setTime(next);
		setPreset(label);
		setProblem(next === null ? null : scheduleProblem(next.notBefore, Date.now()));
	}

	function choosePreset(label: string): void {
		// The label stays true while the form is open; the instant behind it has to be current.
		const current = schedulePresets(Date.now(), settings).find((entry) => entry.label === label);
		choose(current?.selection ?? null, current === undefined ? null : label);
		setCustomVersion((version) => version + 1);
	}

	function submit(): void {
		if (disabled || mustRead) return;
		const found = chosen === null ? "no_time" : scheduleProblem(chosen.notBefore, Date.now());
		setProblem(found);
		if (chosen !== null && found === null)
			onRequestApproval(scheduleAt(chosen, latenessSec, isReply && holdIfReply));
	}

	if (accountMode !== "full")
		return <p>This account is read-only, so nothing can be scheduled or sent from it.</p>;
	return (
		<div className="desktop-scheduling__form">
			<fieldset disabled={disabled}>
				<legend>When to send</legend>
				{schedulePresets(now, settings).map(({ label }) => (
					<button
						key={label}
						type="button"
						aria-pressed={preset === label}
						onClick={() => choosePreset(label)}
					>
						{label}
					</button>
				))}
				{/* The field reports only a chosen time, so an edit after that has to clear it here. */}
				<fieldset onChange={() => choose(null, null)}>
					<legend>Another time</legend>
					<ScheduleTimeField
						key={customVersion}
						ownerZone={settings.zone}
						disabled={disabled}
						onSelect={(selection) => choose(selection, null)}
					/>
				</fieldset>
			</fieldset>
			<label htmlFor={`${id}-lateness`}>How late it may go out</label>
			<select
				id={`${id}-lateness`}
				value={latenessSec}
				disabled={disabled}
				aria-describedby={`${id}-lateness-help`}
				onChange={(event) => {
					const next = Number(event.currentTarget.value) as LatenessSec;
					if (LATENESS_LABELS.has(next)) setLatenessSec(next);
				}}
			>
				{[...LATENESS_LABELS].map(([value, label]) => (
					<option key={value} value={value}>
						Up to {label}
					</option>
				))}
			</select>
			<p id={`${id}-lateness-help`}>After that it isn't sent and needs your approval again.</p>
			{isReply && (
				<div>
					<input
						id={`${id}-hold`}
						type="checkbox"
						checked={holdIfReply}
						disabled={disabled}
						onChange={(event) => setHoldIfReply(event.currentTarget.checked)}
					/>
					<label htmlFor={`${id}-hold`}>Don't send it if a new reply arrives first</label>
				</div>
			)}
			{mustRead ? (
				<SchedulingNotice controller={notice} scheduling={scheduling} />
			) : (
				<AvailabilityLine scheduling={scheduling} />
			)}
			{chosen !== null && (
				<p role="status">
					Chosen time:{" "}
					<SendTimeText instant={chosen.notBefore} ownerZone={settings.zone} now={now} />
				</p>
			)}
			{problem !== null && (
				<p role="alert" data-error-code={problem}>
					{PROBLEMS[problem]}
				</p>
			)}
			{children}
			<p>Nothing is scheduled until you approve this message and its time with your PIN.</p>
			<button type="button" disabled={disabled || mustRead} onClick={submit}>
				Continue to approval
			</button>
			{onBack !== undefined && (
				<button type="button" onClick={onBack}>
					Back
				</button>
			)}
		</div>
	);
}
