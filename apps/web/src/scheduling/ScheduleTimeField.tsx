import {
	renderLocalWallTime,
	resolveLocalTime,
	ScheduleError,
	type ScheduleErrorCode,
} from "@draftyak/protocol/schedule";
import { IanaZone } from "@draftyak/protocol/tool-v1/kinds";
import { type ReactElement, useEffect, useId, useState } from "react";

export type ScheduleTimeSelection = Readonly<{
	notBefore: number;
	zone: string;
	localWallTime: string;
}>;

export type ScheduleTimeFieldProps = Readonly<{
	ownerZone: string;
	onSelect: (selection: ScheduleTimeSelection) => void;
	disabled?: boolean;
}>;

type Occurrences = readonly [ScheduleTimeSelection, ScheduleTimeSelection];
type ClockChangeCode = "AMBIGUOUS_LOCAL_TIME" | "NONEXISTENT_LOCAL_TIME";

type Draft = Readonly<{
	zone: string;
	wall: string;
	error: ScheduleErrorCode | null;
	selection: ScheduleTimeSelection | null;
	occurrences: Occurrences | null;
}>;

const MESSAGES: Readonly<Record<ScheduleErrorCode, string>> = {
	INVALID_INPUT: "Enter a valid local date and time in the owner time zone.",
	NONEXISTENT_LOCAL_TIME: "This local time does not exist in the owner time zone.",
	AMBIGUOUS_LOCAL_TIME: "This local time occurs twice. Choose an occurrence.",
	SCHEDULING_UNAVAILABLE: "Scheduling is unavailable in this browser.",
};

function errorCode(error: unknown): ScheduleErrorCode {
	if (error instanceof ScheduleError) {
		switch (error.code) {
			case "INVALID_INPUT":
			case "NONEXISTENT_LOCAL_TIME":
			case "AMBIGUOUS_LOCAL_TIME":
			case "SCHEDULING_UNAVAILABLE":
				return error.code;
		}
	}
	return "INVALID_INPUT";
}

function selectionFor(notBefore: number, zone: string): ScheduleTimeSelection {
	return Object.freeze({ notBefore, zone, localWallTime: renderLocalWallTime(notBefore, zone) });
}

function wallOf(selection: ScheduleTimeSelection): string {
	return selection.localWallTime.slice(0, -6);
}

interface OverlapTemporal {
	readonly PlainDateTime: {
		from(
			wall: string,
			options: { overflow: "reject" },
		): {
			toZonedDateTime(
				zone: string,
				options: { disambiguation: "earlier" | "later" },
			): { readonly epochMilliseconds: number };
		};
	};
}

/** The two real instants around a wall time that the zone's clock change repeats or skips. */
function clockChangeChoices(code: ClockChangeCode, wall: string, zone: string): Occurrences {
	const temporal = Reflect.get(globalThis, "Temporal") as OverlapTemporal | undefined;
	if (temporal === undefined) throw new ScheduleError("SCHEDULING_UNAVAILABLE");
	const plain = temporal.PlainDateTime.from(wall, { overflow: "reject" });
	const first = selectionFor(
		plain.toZonedDateTime(zone, { disambiguation: "earlier" }).epochMilliseconds,
		zone,
	);
	const second = selectionFor(
		plain.toZonedDateTime(zone, { disambiguation: "later" }).epochMilliseconds,
		zone,
	);
	const firstWall = wallOf(first);
	const secondWall = wallOf(second);
	const expected =
		code === "AMBIGUOUS_LOCAL_TIME"
			? firstWall === wall && secondWall === wall && first.localWallTime !== second.localWallTime
			: firstWall < wall && secondWall > wall;
	if (first.notBefore >= second.notBefore || !expected) throw new ScheduleError("INVALID_INPUT");
	return [first, second];
}

export function ScheduleTimeField(props: ScheduleTimeFieldProps): ReactElement {
	const zoneKey = typeof props.ownerZone === "string" ? props.ownerZone : "";
	return <ScheduleTimeInput key={zoneKey} {...props} />;
}

function ScheduleTimeInput({ ownerZone, onSelect, disabled = false }: ScheduleTimeFieldProps) {
	const id = useId();
	const [draft, setDraft] = useState<Draft>(() => ({
		zone: ownerZone,
		wall: "",
		error: null,
		selection: null,
		occurrences: null,
	}));
	const validZone = typeof ownerZone === "string" && IanaZone.safeParse(ownerZone).success;
	let contextError: ScheduleErrorCode | null = validZone ? null : "INVALID_INPUT";
	if (contextError === null) {
		try {
			if (Reflect.get(globalThis, "Temporal") === undefined)
				contextError = "SCHEDULING_UNAVAILABLE";
		} catch {
			contextError = "SCHEDULING_UNAVAILABLE";
		}
	}
	const current = draft.zone === ownerZone;
	const wall = current ? draft.wall : "";
	const selection = current ? draft.selection : null;
	const shownError = contextError ?? (current ? draft.error : null);
	const blocked = disabled || contextError !== null;
	const occurrences = current && !blocked ? draft.occurrences : null;
	const zoneId = `${id}-zone`;
	const helpId = `${id}-help`;
	const errorId = `${id}-error`;

	useEffect(() => {
		if (!blocked) return;
		setDraft((previous) =>
			previous.occurrences ? { ...previous, occurrences: null, error: null } : previous,
		);
	}, [blocked]);

	function showError(error: ScheduleErrorCode, choices: Occurrences | null = null) {
		setDraft({ zone: ownerZone, wall, error, selection: null, occurrences: choices });
	}

	function commit(occurrence?: 0 | 1) {
		if (disabled) return;
		if (contextError !== null) {
			showError(contextError);
			return;
		}
		let next: ScheduleTimeSelection;
		try {
			const notBefore = resolveLocalTime(wall, ownerZone);
			if (occurrence !== undefined) {
				showError("INVALID_INPUT");
				return;
			}
			next = selectionFor(notBefore, ownerZone);
		} catch (error) {
			const code = errorCode(error);
			if (code !== "AMBIGUOUS_LOCAL_TIME" && code !== "NONEXISTENT_LOCAL_TIME") {
				showError(code);
				return;
			}
			let choices: Occurrences;
			try {
				choices = clockChangeChoices(code, wall, ownerZone);
			} catch (choiceError) {
				showError(errorCode(choiceError));
				return;
			}
			if (
				occurrence === undefined ||
				!occurrences ||
				occurrences[occurrence].notBefore !== choices[occurrence].notBefore ||
				occurrences[occurrence].localWallTime !== choices[occurrence].localWallTime
			) {
				showError(code, choices);
				return;
			}
			next = choices[occurrence];
		}
		setDraft({
			zone: ownerZone,
			wall: wallOf(next),
			error: null,
			selection: next,
			occurrences: null,
		});
		onSelect(next);
	}

	return (
		<div>
			<p id={zoneId}>Owner time zone: {validZone ? ownerZone : "Unavailable"}</p>
			<label htmlFor={id}>Local date and time</label>
			<input
				id={id}
				type="datetime-local"
				step={60}
				required
				value={wall}
				disabled={blocked}
				aria-describedby={`${zoneId} ${helpId}${shownError ? ` ${errorId}` : ""}`}
				aria-invalid={shownError !== null && shownError !== "SCHEDULING_UNAVAILABLE"}
				onChange={(event) => {
					setDraft({
						zone: ownerZone,
						wall: event.currentTarget.value,
						error: null,
						selection: null,
						occurrences: null,
					});
				}}
				onKeyDown={(event) => {
					if (event.key === "Enter" && !event.nativeEvent.isComposing) {
						event.preventDefault();
						commit();
					}
				}}
			/>
			<p id={helpId}>Choose a local date and time, then select Use this time.</p>
			<button type="button" disabled={blocked} onClick={() => commit()}>
				Use this time
			</button>
			{shownError && (
				<p id={errorId} role="alert" data-error-code={shownError}>
					{MESSAGES[shownError]}
				</p>
			)}
			{occurrences && shownError === "NONEXISTENT_LOCAL_TIME" && (
				<fieldset>
					<legend>Choose a time before or after the clock change</legend>
					<button type="button" onClick={() => commit(0)}>
						{`Use ${wallOf(occurrences[0]).replace("T", " ")} before the change (UTC${occurrences[0].localWallTime.slice(-6)})`}
					</button>
					<button type="button" onClick={() => commit(1)}>
						{`Use ${wallOf(occurrences[1]).replace("T", " ")} after the change (UTC${occurrences[1].localWallTime.slice(-6)})`}
					</button>
				</fieldset>
			)}
			{occurrences && shownError === "AMBIGUOUS_LOCAL_TIME" && (
				<fieldset>
					<legend>Choose an occurrence by UTC offset</legend>
					<button type="button" onClick={() => commit(0)}>
						Use first occurrence (UTC{occurrences[0].localWallTime.slice(-6)})
					</button>
					<button type="button" onClick={() => commit(1)}>
						Use second occurrence (UTC{occurrences[1].localWallTime.slice(-6)})
					</button>
				</fieldset>
			)}
			{selection && (
				<output aria-label="Selected local time" aria-live="polite">
					{selection.localWallTime}
				</output>
			)}
		</div>
	);
}
