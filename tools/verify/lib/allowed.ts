// The allowed set: reserved code may sit only below ALLOWED_ROOTS and in ALLOWED_CRATES, ALLOWED_DOCS
// are the only other paths that may name a reserved word, and PINNED_FILES the only ordinary files
// that may connect to a reserved package or crate. Only the reserved files' maintainer changes them;
// a test pins each list whole.
// A package below one root can't depend on one below another: the gate and the pre-install check
// refuse that link in the lockfile.
export const ALLOWED_ROOTS: readonly string[] = Object.freeze([
	"apps/hub-siwc/",
	"packages/fakes-siwc/",
	"packages/protocol-siwc/",
	"packages/web-siwc/",
	"plugins/ai-responses-siwc/",
	"spikes/s07-siwc/",
]);
export const ALLOWED_DOCS: readonly string[] = Object.freeze([
	"docs/roadmap/m7-siwc.md",
	"docs/runbooks/m7-siwc.md",
	"docs/adr/0009-s07-siwc-sign-in-with-chatgpt.md",
]);

// One reserved Rust crate: a library whose files the gate reads as ordinary Rust, but for what its
// name needs (reserved-tripwire.ts's rules for a crate).
export interface ReservedCrate {
	// Its folder, directly below the Cargo workspace's, ending in "/". Its last part is the crate's name.
	readonly root: string;
	// The crates it may depend on: one of this repository with its path as the crate's Cargo.toml
	// gives it, an installed one with the features the crate may turn on.
	readonly dependencies: Readonly<Record<string, string | readonly string[]>>;
}
export const ALLOWED_CRATES: readonly ReservedCrate[] = Object.freeze([
	{
		root: "crates/draftyak-siwc/",
		dependencies: {
			"draftyak-protocol": "../draftyak-protocol",
			serde: ["derive"],
			serde_json: [],
			thiserror: [],
		},
	},
]);

// One ordinary file that connects to one reserved package and does nothing else, or one ordinary Rust
// file that uses one reserved crate (lib/pins.ts).
export interface PinnedFile {
	// The first branch that holds the file, by the name of its roadmap page: m7 for docs/roadmap/m7.md.
	readonly on: string;
	// Below the repository root, with / separators, exactly as git and the disk spell it.
	readonly file: string;
	// The SHA-256 of its bytes as they are on disk.
	readonly sha256: string;
	// The reserved package's or crate's folder, one of ALLOWED_ROOTS or of ALLOWED_CRATES.
	readonly root: string;
	// Its name, which the package that holds the file may then depend on.
	readonly name: string;
}

// In the order of their paths. The entries of later branches stand here too, as LATER_USES do
// (lib/references.ts): this branch's gate judges those branches' checkouts as well.
export const PINNED_FILES: readonly PinnedFile[] = Object.freeze([
	{
		on: "m7",
		file: "apps/hub/src/kernel/compositions.ts",
		sha256: "19cf390033d03b010aeb44e2ee4f7e938cb6a3631fdb59c5f2bf5fd4ec5f1ea0",
		root: "apps/hub-siwc/",
		name: "@draftyak/hub-siwc",
	},
	{
		on: "m7",
		file: "apps/web/src/app/compositions.ts",
		sha256: "a24b01f342762425af293199cf8360ebb61002f7f3561ab88f3da7b66aae913f",
		root: "packages/web-siwc/",
		name: "@draftyak/web-siwc",
	},
]);
