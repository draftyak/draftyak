import { MAX_PERFORMANCE_SAMPLES, summarizePerformanceSamples } from "./performance.ts";

const usage = [
	"Usage: pnpm --dir tools/launch-checks --silent run performance:samples",
	"Read a UTF-8 JSON array of durations in milliseconds from stdin (up to 32 MiB).",
	"Print the sample count, nearest-rank p95 and budget as JSON.",
	"Exit codes: 0 below budget, 1 at or above budget, 2 invalid input or arguments.",
].join("\n");

async function main(argv: readonly string[]): Promise<number> {
	const args = argv[0] === "--" ? argv.slice(1) : argv;
	if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
		console.log(usage);
		return 0;
	}
	if (args.length || process.stdin.isTTY) {
		console.error(usage);
		return 2;
	}

	const chunks: Buffer[] = [];
	let bytes = 0;
	try {
		for await (const chunk of process.stdin) {
			bytes += chunk.length;
			if (bytes > 32 * 1024 * 1024) {
				console.error("performance:samples: input exceeds 32 MiB");
				return 2;
			}
			chunks.push(chunk);
		}
		const input = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
		const samples: unknown = JSON.parse(input);
		if (!Array.isArray(samples)) throw new TypeError();
		if (samples.length > MAX_PERFORMANCE_SAMPLES) {
			console.error(
				`performance:samples: at most ${MAX_PERFORMANCE_SAMPLES} samples are supported`,
			);
			return 2;
		}
		const summary = summarizePerformanceSamples(samples);
		console.log(JSON.stringify(summary));
		return summary.strictlyBelowBudget ? 0 : 1;
	} catch {
		console.error(
			"performance:samples: expected a nonempty JSON array of finite, nonnegative durations",
		);
		return 2;
	}
}

if (typeof import.meta.main !== "boolean") {
	console.error("nothing ran: this Node can't say if it started this file (see .node-version)");
	process.exit(1);
}
if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
