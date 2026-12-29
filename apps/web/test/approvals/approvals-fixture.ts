import { type Mock, vi } from "vitest";
import {
	createSendApprovals,
	type OpenReview,
	type SendApprovals,
	type SendApprovalsOptions,
} from "../../src/approvals/send-approvals.ts";

type Cancel = SendApprovalsOptions["client"]["cancelOutboxItem"];
export interface ApprovalsHarness {
	readonly approvals: SendApprovals;
	/** The app's trusted window. It opens unless a test says otherwise. */
	readonly openReview: Mock<OpenReview>;
	/** The hub takes every send back unless a test says otherwise. */
	readonly cancelOutboxItem: Mock<Cancel>;
	readonly onNews: Mock<() => void>;
	/** Lets time pass on this computer. */
	readonly wait: (milliseconds: number) => void;
}

const made: SendApprovals[] = [];

/** The two steps of the owner, as the desktop app has them or as a browser has them. */
export function approvalsHarness(host: "app" | "browser" = "app"): ApprovalsHarness {
	const openReview = vi.fn<OpenReview>(async () => ({ status: "opened", code: null }));
	const cancelOutboxItem = vi.fn<Cancel>(async (outboxId) => ({
		outboxId,
		outcome: "cancelled",
		state: "CANCELLED",
		stateReason: null,
	}));
	const onNews = vi.fn<() => void>();
	let now = 5000;
	const approvals = createSendApprovals({
		client: { cancelOutboxItem },
		openReview: () => (host === "app" ? openReview : undefined),
		onNews,
		passed: () => now,
	});
	made.push(approvals);
	return {
		approvals,
		openReview,
		cancelOutboxItem,
		onNews,
		wait: (milliseconds) => {
			now += milliseconds;
		},
	};
}

export async function closeApprovals(): Promise<void> {
	await Promise.all(made.splice(0).map((approvals) => approvals.close()));
}
