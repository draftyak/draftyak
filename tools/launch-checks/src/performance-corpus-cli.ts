import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { generatePerformanceCorpusJsonl } from "./performance.ts";

const usage = "Usage: node tools/launch-checks/src/performance-corpus-cli.ts [--help]\n";

async function main(argv: readonly string[]): Promise<number> {
	if (argv.length === 1 && argv[0] === "--help") {
		process.stdout.write(usage);
		return 0;
	}
	if (argv.length !== 0) {
		process.stderr.write(usage);
		return 2;
	}
	try {
		await pipeline(
			Readable.from(generatePerformanceCorpusJsonl(), { objectMode: false }),
			process.stdout,
		);
		return 0;
	} catch {
		process.stderr.write("Could not write the performance corpus.\n");
		return 1;
	}
}

if (typeof import.meta.main !== "boolean") {
	console.error("nothing ran: this Node can't say if it started this file (see .node-version)");
	process.exit(1);
}
if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
