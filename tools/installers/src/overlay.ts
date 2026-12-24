import path from "node:path";
import type { InstallerTarget } from "./targets.ts";

/**
 * Where the stage goes inside the app's resource folder. It has a folder of its own because the
 * hub's check of a signed release refuses any other file in the folder that holds its Node.
 */
export const RESOURCE_FOLDER = "hub-runtime";

/** Ubuntu 24.04 package names. The last entry is the Secret Service provider: GNOME or KDE. */
export const DEB_DEPENDS: readonly string[] = Object.freeze([
	"libwebkit2gtk-4.1-0",
	"libayatana-appindicator3-1",
	"gnome-keyring | libkf5wallet-bin",
]);

/** Every folder is absolute, in the notation of the target's system. */
export interface OverlayInput {
	readonly target: InstallerTarget;
	/** The private copy of the stage. */
	readonly stage: string;
	/** The app's src-tauri folder. */
	readonly app: string;
	readonly templates: string;
}

function platformSettings(
	{ target, templates }: OverlayInput,
	paths: typeof path.posix,
): Readonly<Record<string, unknown>> {
	if (target.platform === "win")
		return {
			windows: {
				// The other modes make the installer fetch or carry Microsoft's WebView2 setup.
				webviewInstallMode: { type: "skip" },
				nsis: {
					// Tauri has no setting for the folder, so hooks.nsh chooses it.
					installMode: "currentUser",
					installerHooks: paths.join(templates, "hooks.nsh"),
				},
			},
		};
	if (target.platform === "darwin") return { macOS: { signingIdentity: "-" } };
	return {
		linux: {
			deb: {
				depends: [...DEB_DEPENDS],
				preInstallScript: paths.join(templates, "deb-preinst.sh"),
				postInstallScript: paths.join(templates, "deb-postinst.sh"),
				preRemoveScript: paths.join(templates, "deb-prerm.sh"),
			},
		},
	};
}

/** What `tauri build --config` lays over the app's own settings for one installer. */
export function overlay(input: OverlayInput): Readonly<Record<string, unknown>> {
	const { target, stage, app, templates } = input;
	const paths = target.platform === "win" ? path.win32 : path.posix;
	if (![stage, app, templates].every((folder) => paths.isAbsolute(folder)))
		throw new Error("installer paths must be absolute");
	if (stage.includes("*")) throw new Error("the bundler reads * in a resource path as a pattern");
	if (paths.parse(stage).root.toLowerCase() !== paths.parse(app).root.toLowerCase())
		throw new Error("the bundler ignores drive letters: use a folder on the repository's drive");
	return {
		bundle: {
			active: true,
			// The bundler deletes an app it was not asked for, and the signature check needs it.
			targets: target.platform === "darwin" ? ["app", target.bundle] : [target.bundle],
			createUpdaterArtifacts: false,
			resources: { [stage]: RESOURCE_FOLDER },
			...platformSettings(input, paths),
		},
	};
}
