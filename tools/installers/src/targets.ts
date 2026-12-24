/** One installer of the desktop pilot. The names follow bundle-hub's stage targets. */
export interface InstallerTarget {
	readonly platform: "win" | "darwin" | "linux";
	readonly arch: "x64" | "arm64";
	readonly bundle: "nsis" | "dmg" | "deb";
	readonly triple: string;
	readonly extension: ".exe" | ".dmg" | ".deb";
	readonly node: "node.exe" | "node";
}

const target = (row: InstallerTarget): InstallerTarget => Object.freeze(row);

export const INSTALLER_TARGETS: readonly InstallerTarget[] = Object.freeze([
	target({
		platform: "win",
		arch: "x64",
		bundle: "nsis",
		triple: "x86_64-pc-windows-msvc",
		extension: ".exe",
		node: "node.exe",
	}),
	target({
		platform: "darwin",
		arch: "arm64",
		bundle: "dmg",
		triple: "aarch64-apple-darwin",
		extension: ".dmg",
		node: "node",
	}),
	target({
		platform: "linux",
		arch: "x64",
		bundle: "deb",
		triple: "x86_64-unknown-linux-gnu",
		extension: ".deb",
		node: "node",
	}),
]);

/** Each installer is built on the system it is for. */
export function hostTarget(
	platform: string = process.platform,
	arch: string = process.arch,
): InstallerTarget {
	const name = platform === "win32" ? "win" : platform;
	const found = INSTALLER_TARGETS.find((row) => row.platform === name && row.arch === arch);
	if (!found)
		throw new Error("installers are built on Windows x64, Apple-silicon macOS and Linux x64 only");
	return found;
}
