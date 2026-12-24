import type { Command } from "../command-contract.ts";
import { ControlFailure } from "../control/client.ts";
import {
	DATA_DIR_USAGE,
	DEVICE_ID_USAGE,
	type Hub,
	hubCommand,
	NOT_COMPLETED_YET,
	quoted,
	recoveryText,
} from "../control/hub-command.ts";
import {
	AGREEMENT,
	DEVICE_DIGITS,
	RECOVERY_CODE,
	requireTerminal,
	withAnswers,
} from "../control/terminal.ts";
import { record } from "../records.ts";

const USAGE = `Usage: draftyak recovery start --data-dir <folder>
       draftyak recovery status --data-dir <folder>
       draftyak recovery cancel --data-dir <folder>
       draftyak recovery complete <device id> --data-dir <folder>
For when no device is left that can approve.
start     asks for the recovery code. The hub then has to run for 24 hours.
status    says how long it still has to wait.
cancel    stops it.
complete  gives one paired device the right to approve. It asks for its digits and the code.
A recovery can't be finished yet: complete needs a new device that was paired during the recovery,
and the command that lets one pair is still missing.
The lost device has to be revoked first: draftyak device revoke, once the recovery has started.
${DEVICE_ID_USAGE}${DATA_DIR_USAGE}`;

async function current(hub: Hub): Promise<unknown> {
	const { locked, recovery } = record(await hub.request("status"), [
		"locked",
		"version",
		"recovery",
	]);
	if (locked !== false) throw new ControlFailure("HUB_LOCKED");
	return recovery;
}

export const command: Command = hubCommand("recovery", USAGE, {
	start: {
		async run(hub) {
			requireTerminal();
			const running = await current(hub);
			if (running !== null) return hub.say(recoveryText(running));
			hub.say(
				`A recovery gives one new device the right to approve, once the hub has run for 24 hours. ${NOT_COMPLETED_YET} To stop it, use draftyak recovery cancel.`,
			);
			const started = await withAnswers([RECOVERY_CODE], (code) =>
				hub.request("recovery.start", { code }),
			);
			hub.say(recoveryText(started));
		},
	},
	status: {
		async run(hub) {
			hub.say(recoveryText(await current(hub)));
		},
	},
	cancel: {
		async run(hub) {
			const { cancelled } = record(await hub.request("recovery.cancel"), ["cancelled"]);
			hub.say(cancelled === true ? "The recovery is stopped." : "No recovery was under way.");
		},
	},
	complete: {
		id: true,
		async run(hub, device) {
			requireTerminal();
			const { name } = await hub.request("device.pending", { device });
			hub.say(
				`This lets the device that calls itself ${quoted(name)} approve and send messages, and manage this hub. It ends the recovery.`,
			);
			await withAnswers([AGREEMENT, DEVICE_DIGITS, RECOVERY_CODE], (_yes, sas, code) =>
				hub.request("recovery.complete", { device, sas, code }),
			);
			hub.say("Done. That device can approve now.");
		},
	},
});
