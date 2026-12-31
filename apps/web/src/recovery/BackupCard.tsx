import { type ReactElement, useEffect, useSyncExternalStore } from "react";
import { Fact } from "../desktop/DesktopParts.tsx";
import { displayTime } from "../inbox/presentation.ts";
import type { BackupController, BackupSnapshot } from "./backup-controller.ts";
import type { BackupState } from "./backup-port.ts";
import { backupText, isProblem } from "./backup-text.ts";
import "./backup-card.css";

const REMINDERS: Readonly<Record<NonNullable<BackupSnapshot["due"]>, string>> = {
	first:
		"This computer hasn't saved a backup of your hub yet. Without one, a broken disk takes your hub's accounts, drafts and settings with it.",
	old: "The last backup from this computer is more than 30 days old. What came after it isn't in it, so it is time for a new one.",
};
const STEPS: Readonly<Record<BackupState["step"], string>> = {
	idle: "",
	approving: "Confirm the backup with your PIN in the window that opened. It begins once you have.",
	making:
		"Your hub makes the backup. With a lot of data that can take half an hour. You can go on working meanwhile.",
	choosing: "Choose where to save the backup in the window that opened for it.",
	waiting: "",
	saving: "Saving the backup.",
};
const SILENT = "Your hub doesn't answer at the moment. DraftYak keeps asking.";

/** How the last press or the last backup ended, unless something newer goes on. */
function resultOf({ state, asking, refusal }: BackupSnapshot): string | null {
	return asking === null ? (refusal ?? state?.code ?? null) : null;
}

function statusText(snapshot: BackupSnapshot): string {
	const { state, asking } = snapshot;
	const result = resultOf(snapshot);
	if (state === null) return "Asking DraftYak about your backups.";
	if (asking === "start") return "Opening the window that asks for your PIN.";
	if (result !== null && !isProblem(result)) return backupText(result);
	return state.silent ? SILENT : STEPS[state.step];
}

function Progress({ percent }: { readonly percent: number }): ReactElement {
	return (
		<p className="backup-card__progress">
			<progress aria-label="Saved so far" max={100} value={percent} />
			<span aria-hidden="true">{percent}%</span>
		</p>
	);
}

/** Backs the hub up. What is in the file, its place and the PIN stay in windows of the app itself. */
export function BackupCard({
	controller,
}: {
	readonly controller: BackupController;
}): ReactElement {
	const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
	useEffect(() => controller.open(), [controller]);
	const { state, due, asking } = snapshot;
	const result = resultOf(snapshot);
	const step = state?.step ?? "idle";
	const begun = step !== "idle" && step !== "approving";
	const busy = state === null || asking !== null;
	const startable = !busy && !begun;
	const last = state?.last ?? null;
	const at = displayTime(last);
	return (
		<div className="backup-card">
			<p>
				A backup is one encrypted file with what your hub keeps itself, such as accounts, devices,
				drafts and settings. Your mail and chats aren't in it: a hub that was restored from a backup
				fetches them again. For that, turn its plugins on again first, under Plugins, and then sign
				in again to each account. No messages arrive before that. The keys of your AI providers have
				to be entered again as well.
			</p>
			{state !== null && (
				<dl>
					<Fact term="Last backup from this computer">
						{last === null ? (
							"None yet"
						) : (
							<time dateTime={at.dateTime ?? undefined}>{at.text}</time>
						)}
					</Fact>
				</dl>
			)}
			{due !== null && step === "idle" && <p className="backup-card__reminder">{REMINDERS[due]}</p>}
			<p role="status">{statusText(snapshot)}</p>
			{result !== null && isProblem(result) && (
				<p role="alert">
					{backupText(result)} Code: <code>{result}</code>
				</p>
			)}
			{step === "saving" && state?.percent != null && <Progress percent={state.percent} />}
			<div className="backup-card__actions">
				<button
					type="button"
					aria-disabled={!startable}
					onClick={() => startable && controller.act("start")}
				>
					Back up now
				</button>
				{step === "waiting" && (
					<button type="button" aria-disabled={busy} onClick={() => controller.act("choose")}>
						Choose where to save it
					</button>
				)}
				{begun && (
					<button type="button" aria-disabled={busy} onClick={() => controller.act("stop")}>
						Stop the backup
					</button>
				)}
			</div>
		</div>
	);
}
