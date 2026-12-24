import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkSite } from "@draftyak/launch-checks/docs";
import { build } from "astro";
import { prepare } from "./prepare.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
// Astro reports every build, in CI too, unless this is set. It ignores DO_NOT_TRACK.
process.env.ASTRO_TELEMETRY_DISABLED = "1";

prepare(path.resolve(root, "../.."), path.join(root, "src/content/docs/generated"));
// Without `force`, Astro takes unchanged pages from its cache and never looks at their links again.
await build({ root, force: true });
const { problems } = await checkSite(path.join(root, "dist"));
for (const problem of problems) console.error(problem);
if (problems.length > 0) process.exitCode = 1;
