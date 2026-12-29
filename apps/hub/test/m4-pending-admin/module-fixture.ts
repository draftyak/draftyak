import type { AdminOp, AdminOpRun } from "../../src/authz/admin-ops.ts";
import type {
	HubApprovalWindow,
	HubComposition,
	HubCompositionContext,
	HubReviewPorts,
	HubReviewSubject,
} from "../../src/kernel/composition.ts";
import { noteModule } from "../lifecycle/composition-helpers.ts";
import type { SessionFixture } from "../lifecycle/session-helpers.ts";

/** The made-up module's one kind, which the hub itself neither reviews nor runs. */
export const KIND = "ai.credential-disconnect";
/** What the audit records call it. */
export const ACTION = "admin.ai.credential_disconnect";
export const subjectOf = (instance: string | undefined): Readonly<Record<string, unknown>> => ({
	instance,
	name: "DYTEST",
	account: "dytest-owner@example.invalid",
});
export const finished = (): AdminOpRun => ({
	notices: [],
	done: Promise.resolve({ ok: true, ownerAction: false, notices: [] }),
});

export interface ModuleHooks {
	/** Replaces what the review shows. */
	subject?(
		ids: readonly string[],
		asked: { readonly device: string },
		context: HubCompositionContext,
	): unknown;
	run?(op: AdminOp, signal: AbortSignal, context: HubCompositionContext): AdminOpRun;
	authorization?(id: string, device: string): unknown;
	readonly reviews?: readonly string[];
	readonly runs?: readonly string[];
}
export interface MadeUpModule {
	readonly composition: HubComposition;
	/** Every operation that the module ran. */
	readonly ops: AdminOp[];
	/** Every review it was asked for, then every call about an approved operation. */
	readonly asked: unknown[][];
	readonly ports: HubReviewPorts[];
}

/** An optional module with one kind of operation that a device can approve. */
export function madeUpModule(files: SessionFixture, hooks: ModuleHooks = {}): MadeUpModule {
	const ops: AdminOp[] = [],
		asked: unknown[][] = [],
		ports: HubReviewPorts[] = [];
	let lent: HubCompositionContext;
	const { composition } = noteModule(files, {
		compose(context) {
			lent = context;
			for (const kind of hooks.runs ?? [KIND])
				context.adminOps.registerAdminOp(kind, async (op, { signal }) => {
					ops.push(op);
					return hooks.run?.(op, signal, context) ?? finished();
				});
		},
		answer: (composed) => ({
			...composed,
			approvalWindow(given: HubReviewPorts): HubApprovalWindow {
				ports.push(given);
				const subject = ((ids, device) => {
					asked.push(["subject", ids, device]);
					return hooks.subject ? hooks.subject(ids, device, lent) : subjectOf(ids[0]);
				}) as HubReviewSubject;
				return {
					subjects: Object.fromEntries((hooks.reviews ?? [KIND]).map((kind) => [kind, subject])),
					authorization(id, device) {
						asked.push(["authorization", id, device]);
						return (
							hooks.authorization
								? hooks.authorization(id, device)
								: { status: 404, body: { code: "NOT_FOUND" } }
						) as ReturnType<HubApprovalWindow["authorization"]>;
					},
				};
			},
		}),
	});
	return { composition, ops, asked, ports };
}
