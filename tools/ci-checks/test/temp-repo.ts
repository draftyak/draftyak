import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export interface TempRepo {
	readonly dir: string;
	git(...args: string[]): string;
	write(file: string, content: string | Uint8Array): void;
	commit(message: string, author?: string): string;
	remove(): void;
}

// A throwaway repository for tests, isolated from the user's git config (signing, hooks, eol) and
// without background maintenance, which writes into .git while a test reads or removes it. Its own
// config names empty excludes and attributes files: git reads its default global ones (git/ignore
// and git/attributes under XDG_CONFIG_HOME, or ~/.config) whatever GIT_CONFIG_GLOBAL names.
export function tempRepo(): TempRepo {
	const root = mkdtempSync(path.join(tmpdir(), "draftyak-ci-checks-"));
	const dir = path.join(root, "repo");
	const config = path.join(root, "gitconfig");
	// Git hooks can export a repository, index and configuration to every child.
	const environment = Object.fromEntries(
		Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("GIT_")),
	);
	mkdirSync(dir);
	writeFileSync(config, "[maintenance]\n\tauto = false\n");
	const run = (args: string[], env: Record<string, string> = {}): string => {
		const result = spawnSync("git", args, {
			cwd: dir,
			encoding: "utf8",
			env: { ...environment, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1", ...env },
		});
		if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
		return result.stdout.trim();
	};
	run(["init", "-q", "-b", "main"]);
	for (const [key, name] of [
		["core.excludesFile", "excludes"],
		["core.attributesFile", "attributes"],
	] as const) {
		writeFileSync(path.join(root, name), "");
		run(["config", key, path.join(root, name)]);
	}
	return {
		dir,
		git: (...args) => run(args),
		write: (file, content) => {
			mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
			writeFileSync(path.join(dir, file), content);
		},
		commit: (message, author = "Ada Lovelace <ada@example.com>") => {
			const [, name = "", email = ""] = /^(.*) <(.*)>$/.exec(author) ?? [];
			run(["add", "-A"]);
			run(["commit", "-q", "--allow-empty", "-m", message], {
				GIT_AUTHOR_NAME: name,
				GIT_AUTHOR_EMAIL: email,
				GIT_COMMITTER_NAME: name,
				GIT_COMMITTER_EMAIL: email,
			});
			return run(["rev-parse", "HEAD"]);
		},
		remove: () => rmSync(root, { recursive: true, force: true }),
	};
}
