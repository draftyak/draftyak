import type { AiCredentialOperation, AiModuleHost } from "../../../apps/web/src/index.ts";

/** What the app lends the plan's parts. */
export type PlanHost = AiModuleHost;
export type PlanApprovals = NonNullable<PlanHost["approvals"]>;
/** The admin operations behind a sign-in and a disconnect. */
export type PlanOperation = AiCredentialOperation;
