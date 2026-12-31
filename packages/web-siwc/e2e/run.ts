import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build, preview } from "vite";
import { OFF_NOTICE, reservedTestsOn } from "../../../reserved-tests.ts";

// Builds the plan's screens with the app's own settings, serves them on this computer and runs the
// browser tests: node e2e/run.ts --project=chromium, then --project=webkit.

const here = (file: string): string => fileURLToPath(new URL(file, import.meta.url));
const projects = process.argv.slice(2);
if (projects.some((each) => each !== "--project=chromium" && each !== "--project=webkit"))
	throw new Error("Browser tests accept only explicit chromium/webkit project selections");

async function run(): Promise<number> {
	const configFile = here("./vite.config.ts");
	const built = [await build({ configFile })].flat();
	const files = built.flatMap((bundle) => ("output" in bundle ? bundle.output : []));
	const server = await preview({
		configFile,
		preview: { host: "127.0.0.1", port: 0, strictPort: true },
	});
	try {
		const address = server.httpServer.address();
		if (address === null || typeof address === "string") throw new Error("No local port");
		const cli = createRequire(here("../../../apps/web/package.json")).resolve(
			"@playwright/test/cli",
		);
		const child = spawn(
			process.execPath,
			[cli, "test", "--config", here("./playwright.config.ts"), ...projects],
			{
				stdio: "inherit",
				windowsHide: true,
				env: {
					...process.env,
					DRAFTYAK_E2E_BASE_URL: `http://127.0.0.1:${address.port}`,
					DRAFTYAK_E2E_ALLOWED_PATHS: JSON.stringify([
						"/",
						...files.map(({ fileName }) => `/${fileName}`),
					]),
				},
			},
		);
		return await new Promise<number>((resolve) => {
			child.once("error", () => resolve(1));
			child.once("close", (code) => resolve(code ?? 1));
		});
	} finally {
		await server.close();
	}
}

if (reservedTestsOn()) process.exitCode = await run();
else console.log(OFF_NOTICE);
