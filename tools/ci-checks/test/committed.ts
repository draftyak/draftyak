import { spawnSync } from "node:child_process";

// What git prints in `root`, from its HEAD commit's tree, never from the working copy, which a
// .gitattributes encoding, filter or line-end rule may make differ from what GitHub reads.
const git = (root: string, args: readonly string[]): string => {
	const result = spawnSync("git", [...args], {
		cwd: root,
		encoding: "utf8",
		maxBuffer: 256 * 1024 * 1024,
		windowsHide: true,
	});
	if (result.error || result.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed in ${root}: ${result.stderr}`);
	}
	return result.stdout;
};

// A file as HEAD holds it.
export const committed = (root: string, file: string): string =>
	git(root, ["show", `HEAD:${file}`]);

// The paths of HEAD's tree, below `folder` (and only its own entries) or, with none, every one.
export const committedPaths = (root: string, folder?: string): string[] =>
	git(
		root,
		folder === undefined
			? ["ls-tree", "-r", "-z", "--name-only", "HEAD"]
			: ["ls-tree", "-z", "--name-only", "HEAD", "--", `${folder}/`],
	)
		.split("\0")
		.filter(Boolean);
