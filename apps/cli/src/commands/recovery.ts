import type { Command } from "../command-contract.ts";
import { ControlFailure } from "../control/client.ts";
import {
	DATA_DIR_USAGE,
	type Hub,
	type HubAction,
	hubCommand,
	localTime,
	plain,
	quoted,
	recoveryOf,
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

const USAGE = `Usage: draftyak recovery start [<device id>] --data-dir <folder>
       draftyak recovery status --data-dir <folder>
       draftyak recovery pair --data-dir <folder>
       draftyak recovery pair-here --data-dir <folder>
       draftyak recovery complete <device id> --data-dir <folder>
       draftyak recovery cancel --data-dir <folder>
For when no device is left that can approve. The steps, in this order:
1. start asks for the recovery code. With the id of the lost device it also ends that device's
   access at once. The hub then has to run for 24 hours.
2. status says how long that still takes, and what comes next.
3. draftyak device revoke <device id> ends the lost device's access, if it can still approve.
4. pair opens the only pairing window of this recovery and shows the code for the new device.
   pair-here does the same for the app on this computer while no other device can reach the hub.
5. Pair the new device with that code.
6. complete lets it approve. It asks for that device's digits and for the recovery code.
cancel stops the recovery at any time.
draftyak device list shows the ids of the devices.
${DATA_DIR_USAGE}`;

const NEXT_STEPS = `After the wait:
1. If the lost device can still approve, end its access: draftyak device revoke <device id>
2. Open the only pairing window of this recovery: draftyak recovery pair
3. Pair the new device with the code that this shows.
4. Let the new device approve: draftyak recovery complete <device id>
draftyak device list shows the ids of the devices.`;

async function current(hub: Hub): Promise<unknown> {
	const { locked, recovery } = record(await hub.request("status"), [
		"locked",
		"version",
		"recovery",
	]);
	if (locked !== false) throw new ControlFailure("HUB_LOCKED");
	return recovery;
}

function pairing(command: "recovery.pair" | "recovery.pair-here"): HubAction {
	return {
		async run(hub) {
			requireTerminal();
			const running = await current(hub);
			if (running === null) throw new ControlFailure("RECOVERY_NOT_STARTED");
			if (recoveryOf(running).state !== "ready") throw new ControlFailure("RECOVERY_WAITING");
			hub.say(
				"This opens the only pairing window that this recovery gets. It lasts five minutes, and once the new device has paired, there are five more minutes to let it approve. If you miss either, you have to start a new recovery and wait 24 hours again. So have the new device and the recovery code at hand.",
			);
			const answer = await withAnswers([AGREEMENT], () => hub.request(command));
			const { pairingCode, hubId, expiresAt, onHubOnly } = record(answer, [
				"pairingCode",
				"hubId",
				"expiresAt",
				"onHubOnly",
			]);
			hub.say(`The window is open until ${localTime(expiresAt)}. The new device needs this code:`);
			hub.say(`\n${plain(pairingCode)}\n`);
			if (onHubOnly === true)
				hub.say(
					"Only the app on this computer can use it: the hub has no address that another device could reach.",
				);
			hub.say(`Pair only if the new device shows this ID of the hub: ${plain(hubId)}`);
			hub.say(
				"Then draftyak device list shows the new device's id, and draftyak recovery complete <device id> lets it approve.",
			);
		},
	};
}

export const command: Command = hubCommand("recovery", USAGE, {
	start: {
		id: "optional",
		async run(hub, lost) {
			requireTerminal();
			const running = await current(hub);
			if (running !== null && lost === "") {
				hub.say(recoveryText(running));
				return hub.say(NEXT_STEPS);
			}
			hub.say(
				"A recovery lets one new device approve once the hub has run for 24 hours. Until then every paired device can see it, and one that can approve can stop it. So does draftyak recovery cancel.",
			);
			if (lost !== "")
				hub.say(
					"The device you named loses its access at once, and stopping the recovery doesn't give it back. Messages it approved that haven't been sent need approval again.",
				);
			const started = await withAnswers(
				lost === "" ? [RECOVERY_CODE] : [AGREEMENT, RECOVERY_CODE],
				(...answers) => {
					const code = answers.at(-1) as Buffer;
					return hub.request("recovery.start", lost === "" ? { code } : { code, device: lost });
				},
			);
			if (lost !== "") hub.say("The device you named can't get in any more.");
			hub.say(recoveryText(started));
			hub.say(NEXT_STEPS);
		},
	},
	status: {
		async run(hub) {
			const recovery = await current(hub);
			hub.say(recoveryText(recovery));
			if (recovery !== null) hub.say(NEXT_STEPS);
		},
	},
	pair: pairing("recovery.pair"),
	"pair-here": pairing("recovery.pair-here"),
	complete: {
		id: "required",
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
	cancel: {
		async run(hub) {
			const { cancelled } = record(await hub.request("recovery.cancel"), ["cancelled"]);
			hub.say(cancelled === true ? "The recovery is stopped." : "No recovery was under way.");
		},
	},
});
