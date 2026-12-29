import { statfsSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import type { ConfigEnv, ViteUserConfig } from "vitest/config";
import { heavyVitestConfig } from "../../vitest.shared.ts";
import { tempFileScanSupported } from "./test/store/temp-file-observer.ts";

// The tests of the outbox and the sync take nearly half of the unit tests' time. On Windows two jobs
// share the unit tests: with DRAFTYAK_HUB_MAIL_TESTS at false one leaves these out, and at only the
// other runs nothing else. Any other value, or none, runs them all.
const mail = "test/{outbox,sync}/**";

export default function config(env: ConfigEnv): ViteUserConfig {
	const mailTests = env.mode === "test" ? process.env.DRAFTYAK_HUB_MAIL_TESTS : undefined;
	const config = heavyVitestConfig(env, {
		"temp-file-scan": {
			description: "required native SQLite temporary-file observation on Windows, Linux and macOS",
			detect: () => tempFileScanSupported(process.platform),
		},
		ext4: {
			description: "an ext4 temporary folder (statfs type 0xEF53, which ext2 and ext3 share)",
			detect: () => {
				if (process.platform !== "linux") return false;
				try {
					return statfsSync(tmpdir()).type === 0xef53;
				} catch {
					return false;
				}
			},
		},
	});
	config.test = {
		...config.test,
		execArgv: [
			"--require",
			fileURLToPath(new URL("./test/helpers/loopback-preload.cjs", import.meta.url)),
		],
	};
	// The same folders, written out: the reserved gate takes no name for an include.
	if (mailTests === "only") config.test.include = ["test/{outbox,sync}/**/*.test.{ts,tsx}"];
	if (mailTests === "false") config.test.exclude = [...(config.test.exclude ?? []), mail];
	return config;
}
