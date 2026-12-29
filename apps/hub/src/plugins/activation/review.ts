import {
	type AdminOperationReview,
	AdminPluginInstallSubject,
	AdminPluginUpgradeSubject,
} from "@draftyak/protocol/device-api";
import { jcsSha256 } from "@draftyak/protocol/hash";
import type { PluginCandidateRecord } from "../registry/candidates.ts";

/** An approval of it names `subject.to.registryGeneration` as the operation's version. */
export type PluginReview = Extract<
	AdminOperationReview,
	{ readonly kind: "plugin.install" | "plugin.upgrade" }
>;
export type PluginReviewKind = PluginReview["kind"];
export type PluginReviewSubject =
	| { readonly kind: "plugin.install"; readonly subject: AdminPluginInstallSubject }
	| { readonly kind: "plugin.upgrade"; readonly subject: AdminPluginUpgradeSubject };

export function inventoryDigest({ installed }: Pick<PluginCandidateRecord, "installed">): string {
	return jcsSha256(installed.bundle.inventory);
}

/** Another version is an upgrade. The same one is an install, or a way back after a switch-off. */
export function reviewKind({ from, versionId }: PluginCandidateRecord): PluginReviewKind {
	return from === null || from.versionId === versionId ? "plugin.install" : "plugin.upgrade";
}

/** Everything the owner approves: these files and this surface, in place of this selection. */
export function reviewSubject(
	candidate: PluginCandidateRecord,
	appVersion: string,
	surfaceDigest: string,
): PluginReviewSubject {
	const { from, installed } = candidate;
	const base = {
		v: 1,
		registryId: candidate.registryId,
		pluginId: candidate.pluginId,
		ownerUserId: candidate.ownerUserId,
		epoch: candidate.epoch,
		from,
		to: {
			versionId: candidate.versionId,
			version: candidate.version,
			registryGeneration: candidate.expectedGeneration + 1,
			appVersion,
			inventoryDigest: inventoryDigest(candidate),
			manifestDigest: installed.digests.manifest,
			egressDigest: installed.digests.egress,
			sendDigest: installed.digests.send,
			surfaceDigest,
		},
	};
	if (reviewKind(candidate) === "plugin.upgrade")
		return {
			kind: "plugin.upgrade",
			subject: AdminPluginUpgradeSubject.parse({ ...base, intent: "upgrade" }),
		};
	const intent = from === null || from.state === "staged" ? "install" : "re-enable";
	return {
		kind: "plugin.install",
		subject: AdminPluginInstallSubject.parse({ ...base, intent }),
	};
}
