import {
	nativeAppAdmissionArchive,
	nativeAppAdmissionCandidateArchive,
	nativeAppAdmissionReviewInputs,
	openNativeAppAdmission,
} from "../../installer/native-app-admission.ts";
import {
	assertNativePluginInstallerCatalogueCurrent,
	type BundledPluginId,
	type InstalledPlugin,
	nativePluginInstallerCatalogue,
	openNativePluginInstaller,
} from "../installer/index.ts";
import { refuseActivation } from "./errors.ts";

export interface ReleasedPlugin {
	readonly id: BundledPluginId;
	readonly version: string;
}
export interface CheckedPlugin {
	readonly installed: InstalledPlugin;
	/** The surface the release says this version answers with. */
	readonly surfaceDigest: string;
}

/** The plugin packages the running app release was signed with. */
export interface PluginRelease {
	readonly appVersion: string;
	/** One version of each plugin: the one that the owner can be asked to switch on. */
	readonly versions: readonly ReleasedPlugin[];
	archive(id: BundledPluginId, version: string): Promise<Uint8Array>;
	/** Compares the unpacked files with the signed package again; any difference refuses. */
	check(id: BundledPluginId, version: string): Promise<CheckedPlugin>;
	/** Refuses once this release is no longer the one the hub runs from. */
	assertCurrent(): void;
}

/** Only a release that signs each plugin's surface has something the owner can approve. */
export async function openNativePluginRelease(session: unknown): Promise<PluginRelease> {
	const installer = await openNativePluginInstaller(session);
	const catalogue = await nativePluginInstallerCatalogue(session);
	if (catalogue.mode !== "v2-data") return refuseActivation();
	const { expectedSurfaces } = catalogue;
	const admission = await openNativeAppAdmission(session);
	const {
		version: appVersion,
		bundles,
		candidates,
	} = await nativeAppAdmissionReviewInputs(admission, session);
	// A release that also carries another version of a plugin does so to have that one reviewed.
	const versions = bundles.map(({ id, package: { version } }) =>
		Object.freeze({
			id,
			version: candidates.find((item) => item.id === id)?.package.version ?? version,
		}),
	);
	const archive = (id: BundledPluginId, version: string): Promise<Uint8Array> =>
		bundles.some((item) => item.id === id && item.package.version === version)
			? nativeAppAdmissionArchive(admission, session, id)
			: nativeAppAdmissionCandidateArchive(admission, session, id, version);
	return Object.freeze({
		appVersion,
		versions: Object.freeze(versions),
		archive,
		async check(id: BundledPluginId, version: string): Promise<CheckedPlugin> {
			const expected = expectedSurfaces.find((item) => item.id === id && item.version === version);
			if (!expected) return refuseActivation("input");
			const installed = await installer.inspect(id, version, await archive(id, version));
			return Object.freeze({ installed, surfaceDigest: expected.expectedSurfaceDigest });
		},
		assertCurrent: () => assertNativePluginInstallerCatalogueCurrent(session, installer, catalogue),
	});
}
