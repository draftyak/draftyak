import type { Command } from "../command-contract.ts";
import { DATA_DIR_USAGE, hubCommand, plain, recoveryText } from "../control/hub-command.ts";
import { record } from "../records.ts";

const USAGE = `Usage: draftyak status --data-dir <folder>
Says whether the hub is running and unlocked, and whether a recovery is under way.
${DATA_DIR_USAGE}`;

export const command: Command = hubCommand("status", USAGE, {
	"": {
		async run(hub) {
			const { locked, version, recovery } = record(await hub.request("status"), [
				"locked",
				"version",
				"recovery",
			]);
			hub.say(`The hub is running${locked === false ? "" : " and locked"}.`);
			hub.say(`Version ${plain(version)}`);
			if (locked === false) hub.say(recoveryText(recovery));
		},
	},
});
