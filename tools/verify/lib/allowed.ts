// The allowed set: reserved code may sit only below ALLOWED_ROOTS, ALLOWED_DOCS are the only other
// paths that may name a reserved word, and PINNED_FILES the only ordinary files that may connect to
// a reserved package. Only the reserved files' maintainer changes them; a test pins each list whole.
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

// One ordinary file that connects to one reserved package and does nothing else (lib/pins.ts).
export interface PinnedFile {
	// The first branch that holds the file, by the name of its roadmap page: m7 for docs/roadmap/m7.md.
	readonly on: string;
	// Below the repository root, with / separators, exactly as git and the disk spell it.
	readonly file: string;
	// The SHA-256 of its bytes as they are on disk.
	readonly sha256: string;
	// The reserved package's folder, one of ALLOWED_ROOTS.
	readonly root: string;
	// The reserved package's name, which the package that holds the file may then depend on.
	readonly name: string;
}

// In the order of their paths. The entries of later branches stand here too, as LATER_USES do
// (lib/references.ts): this branch's gate judges those branches' checkouts as well.
export const PINNED_FILES: readonly PinnedFile[] = Object.freeze([]);
