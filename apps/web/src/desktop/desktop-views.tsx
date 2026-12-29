import { type ApiDraftSendResult, createApiClient } from "@draftyak/client";
import { OwnerSettings } from "@draftyak/protocol/entities/settings";
import {
	type ReactElement,
	type ReactNode,
	useEffect,
	useId,
	useState,
	useSyncExternalStore,
} from "react";
import type { ApplicationController } from "../app/application-controller.ts";
import type { ApplicationExtension, ExtendedApplication } from "../app/mount-application.tsx";
import type { OpenReview } from "../approvals/send-approvals.ts";
import { changedNothing } from "../composer/draft-controller.ts";
import { DesktopScheduledView } from "../desktop-scheduling/DesktopScheduledView.tsx";
import {
	createSchedulingNoticeController,
	type SchedulingNoticeController,
} from "../desktop-scheduling/notice-controller.ts";
import {
	createScheduledSendsController,
	type ScheduledSendsController,
	SendApprovalError,
	type SendApprovalPort,
} from "../desktop-scheduling/scheduled-sends-controller.ts";
import { createSnapshotStore, type SnapshotStore } from "../platform/snapshot-store.ts";
import { createBackupController } from "../recovery/backup-controller.ts";
import type { BackupPort } from "../recovery/backup-port.ts";
import { knownCallFailure } from "./call-failures.ts";
import { DesktopScreens } from "./DesktopScreens.tsx";
import { createDesktopController, type DesktopFailure } from "./desktop-controller.ts";
import {
	DESKTOP_API_ORIGIN,
	type DesktopPlatform,
	DesktopPlatformError,
} from "./desktop-platform.ts";

type OwnerSettingsSource = ApplicationController["ownerSettings"];

interface ScheduledParts extends Pick<ExtendedApplication, "approvals" | "showDraft"> {
	readonly sends: ScheduledSendsController;
	readonly notice: SchedulingNoticeController;
	readonly ownerSettings: OwnerSettingsSource;
	/** False once the list of scheduled sends turned out not to be offered to this app. */
	readonly served: Pick<SnapshotStore<boolean>, "getSnapshot" | "subscribe">;
	/** The view is shown until the result is called. */
	readonly open: () => () => void;
}

const SCHEDULED_SENDS = "/api/v1/scheduling/outbox";
/** The hub's own word about one screen, which that screen shows. The refresh itself went well. */
const HUB_ANSWERS: readonly (DesktopFailure | null)[] = [
	"NOT_CONFIRMED",
	"FORBIDDEN",
	"NOT_PROVIDED",
];

function ScheduledMessage({ children }: { readonly children: ReactNode }): ReactElement {
	const id = useId();
	return (
		<section aria-labelledby={id}>
			<h2 id={id}>Scheduled messages</h2>
			{children}
		</section>
	);
}

function ScheduledView({ parts }: { readonly parts: ScheduledParts }): ReactElement {
	const { sends, notice, ownerSettings, served, open, approvals, showDraft } = parts;
	const [draft, setDraft] = useState<"opening" | "missing">();
	const isServed = useSyncExternalStore(served.subscribe, served.getSnapshot);
	const settings = useSyncExternalStore(ownerSettings.subscribe, ownerSettings.getSnapshot);
	useEffect(() => open(), [open]);
	if (!isServed)
		return (
			<ScheduledMessage>
				<p role="alert">
					Your hub doesn't show its scheduled messages to this app yet. There may be some all the
					same.
				</p>
				<button type="button" onClick={() => void sends.load()}>
					Ask again
				</button>
			</ScheduledMessage>
		);
	const value =
		"editor" in settings ? OwnerSettings.safeParse(settings.editor.value).data : undefined;
	if (value !== undefined)
		return (
			<>
				<p role="status">{draft === "opening" && "Opening the draft."}</p>
				{draft === "missing" && (
					<p role="alert">
						The draft couldn't be opened from here. Look for its conversation in the inbox.
					</p>
				)}
				<DesktopScheduledView
					controller={sends}
					notice={notice}
					settings={value}
					approvals={approvals}
					onOpenDraft={(draftId) => {
						setDraft("opening");
						void showDraft(draftId).then((shown) => setDraft(shown ? undefined : "missing"));
					}}
				/>
			</>
		);
	if (settings.status === "error")
		return (
			<ScheduledMessage>
				<p role="alert">
					Your time zone couldn't be loaded, so the times of your scheduled messages can't be shown.
				</p>
				<button type="button" onClick={() => void settings.retry()}>
					Try again
				</button>
			</ScheduledMessage>
		);
	return (
		<ScheduledMessage>
			<p role="status">Loading your time zone.</p>
		</ScheduledMessage>
	);
}

/** The two views that only the desktop app has, and its window that approves a send. */
export function createDesktopViews(
	platform: DesktopPlatform,
	{ ownerSettings, approvals, showDraft }: ExtendedApplication,
	backups: BackupPort | null = null,
): ApplicationExtension {
	const served = createSnapshotStore(true);
	/** The typed client only says that a call failed, so this notes a list that nobody offers. */
	async function fetch(request: Request): Promise<Response> {
		const { method, url } = request;
		const listing = method === "GET" && new URL(url).pathname === SCHEDULED_SENDS;
		try {
			const response = await platform.fetch(request);
			if (listing) served.publish(response.status !== 404);
			return response;
		} catch (error) {
			// This page has no name for the list, or the app doesn't pass that name on.
			const code = error instanceof DesktopPlatformError ? error.code : null;
			if (listing && (code === "INVALID_REQUEST" || code === "NOT_FOUND")) served.publish(false);
			throw error;
		}
	}
	const client = createApiClient({
		transport: { fetch },
		baseUrl: new URL(DESKTOP_API_ORIGIN),
	});
	const hub = createDesktopController({
		hub: platform,
		settings: {
			getOwnerSettings: client.getOwnerSettings,
			async putOwnerSettings(value, options) {
				try {
					return await client.putOwnerSettings(value, options);
				} finally {
					// The settings view would save its older copy over this one. A lost answer may hide a save.
					void ownerSettings.refetch(new AbortController().signal).catch(() => {});
				}
			},
		},
	});
	const approval: SendApprovalPort = Object.freeze({
		async requestApproval({ draftId, rev, schedule }, { signal }) {
			const request = { expectedRev: rev, schedule };
			let answer: ApiDraftSendResult;
			try {
				answer = await client.requestDraftSend(draftId, request, { signal });
			} catch (error) {
				throw new SendApprovalError(changedNothing(error) ? "refused" : "unknown");
			}
			if (answer.kind === "conflict") throw new SendApprovalError("changed");
			if (answer.kind === "refused") throw new SendApprovalError(answer.reason);
			approvals.hear([answer.item]);
			await approvals.open(answer.item.id);
			return answer.item;
		},
	} satisfies SendApprovalPort);
	const openReview: OpenReview = async (review, signal) => {
		const { status, code } = await platform.openReview(review, signal);
		// The window is open then, and it shows the refusal itself.
		if (code?.startsWith("REVIEW_") && code !== "REVIEW_ID_INVALID")
			return { status: "explained", code: null };
		return { status, code, help: knownCallFailure(code) };
	};
	const sends = createScheduledSendsController(client, approval);
	const notice = createSchedulingNoticeController(client);
	const backup = backups && createBackupController(backups);
	let shown = 0;
	const scheduled: ScheduledParts = Object.freeze({
		sends,
		notice,
		ownerSettings,
		served,
		approvals,
		showDraft,
		open(): () => void {
			shown += 1;
			const { reading } = sends.getSnapshot();
			// The list loads itself the first time. Later it may be older than the last event.
			if (reading === "current" || reading === "failed") void sends.load();
			return () => {
				shown -= 1;
			};
		},
	});

	async function refetchHub(signal: AbortSignal): Promise<void> {
		try {
			await hub.refetch(signal);
		} catch (error) {
			if (!HUB_ANSWERS.includes(hub.getSnapshot().failure)) throw error;
		}
	}

	async function refetchSends(signal: AbortSignal): Promise<void> {
		if (shown === 0 || sends.getSnapshot().reading === "idle") return;
		try {
			await sends.refetch(signal);
		} catch (error) {
			if (served.getSnapshot()) throw error;
		}
	}

	return Object.freeze({
		views: Object.freeze([
			{
				view: "scheduled",
				label: "Scheduled",
				component: () => <ScheduledView parts={scheduled} />,
			},
			{
				view: "hub",
				label: "This hub",
				component: () => <DesktopScreens controller={hub} backup={backup} />,
			},
		] as const),
		openReview,
		async refetch(signal: AbortSignal): Promise<void> {
			const outcomes = await Promise.allSettled([refetchHub(signal), refetchSends(signal)]);
			if (outcomes.some(({ status }) => status === "rejected"))
				throw new Error("Desktop refresh unavailable");
		},
		async close(): Promise<void> {
			backup?.close();
			await Promise.all([hub.close(), sends.close(), notice.close()]);
		},
	});
}
