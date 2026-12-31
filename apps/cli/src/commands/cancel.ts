import type { Command } from "../command-contract.ts";
import { ControlFailure } from "../control/client.ts";
import { DATA_DIR_USAGE, hubCommand } from "../control/hub-command.ts";
import { record } from "../records.ts";

const USAGE = `Usage: draftyak cancel <message id> --data-dir <folder>
Cancels a message that is waiting to be approved or sent. It becomes a draft again.
${DATA_DIR_USAGE}`;

export const command: Command = hubCommand("cancel", USAGE, {
	"": {
		id: "required",
		async run(hub, outbox) {
			const { cancelled, state } = record(await hub.request("outbox.cancel", { outbox }), [
				"cancelled",
				"state",
			]);
			if (cancelled === true) hub.say("Cancelled. It won't be sent and is a draft again.");
			else if (state === "CANCELLED") hub.say("It was cancelled before. It won't be sent.");
			else if (state === "UNKNOWN") throw new ControlFailure("OUTBOX_UNCERTAIN");
			else
				throw new ControlFailure(
					["SENDING", "RETRY_WAIT"].includes(String(state)) ? "OUTBOX_SENDING" : "OUTBOX_OVER",
				);
		},
	},
});
