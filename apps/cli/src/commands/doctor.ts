import { runDoctor } from "@draftyak/doctor";
import type { Command, CommandContext } from "../command-contract.ts";

export const command: Command = Object.freeze({
	name: "doctor",
	async run(argv: readonly string[], context: CommandContext): Promise<number> {
		const args = argv.slice(1);
		const options = args[0] === "--" ? args.slice(1) : args;
		if (options.length === 1 && (options[0] === "--help" || options[0] === "-h")) {
			context.stderr("Usage: draftyak doctor [--data-dir <absolute-directory>]\n");
			return 0;
		}
		return runDoctor(args, context.stderr);
	},
});
