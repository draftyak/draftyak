import type { Command } from "../command-contract.ts";
import {
	DATA_DIR_USAGE,
	type Hub,
	hubCommand,
	localTime,
	plain,
	quoted,
} from "../control/hub-command.ts";
import {
	AGREEMENT,
	DEVICE_DIGITS,
	PIN,
	requireTerminal,
	withAnswers,
} from "../control/terminal.ts";
import { record } from "../records.ts";

const USAGE = `Usage: draftyak device list --data-dir <folder>
       draftyak device pending <device id> --data-dir <folder>
       draftyak device confirm <device id> --data-dir <folder>
       draftyak device revoke <device id> --data-dir <folder>
list     shows the devices with their ids, and which of them can approve.
pending  shows the digits of a device that waits for confirmation, to compare with its screen.
confirm  lets that device read messages and write drafts. It asks for its digits and your PIN.
revoke   ends a device's access.
${DATA_DIR_USAGE}`;

const KINDS: ReadonlyMap<unknown, string> = new Map([
	["desktop", "desktop app"],
	["mobile", "phone app"],
	["cli", "command line"],
]);
const STATES: ReadonlyMap<unknown, string> = new Map([
	["waiting", "waiting for confirmation"],
	["confirmed", "confirmed"],
	["revoked", "revoked"],
]);

/** The name stands alone at the end of its line, after a label, and nothing follows it there. */
function described(device: unknown): string {
	const { id, name, kind, state, approves, pairedAt } = record(device, [
		"id",
		"name",
		"kind",
		"state",
		"approves",
		"pairedAt",
	]);
	const facts = [
		KINDS.get(kind),
		STATES.get(state) ?? "state unknown",
		approves === true ? "can approve" : "can't approve",
		`paired ${localTime(pairedAt)}`,
	].filter((fact) => fact !== undefined);
	return `${plain(id)}\n  ${facts.join(", ")}\n  calls itself ${quoted(name)}`;
}

async function pending(hub: Hub, device: string): Promise<Record<string, unknown>> {
	return record(await hub.request("device.pending", { device }), [
		"device",
		"name",
		"sas",
		"transportSpkiSha256",
		"signingKey",
	]);
}

export const command: Command = hubCommand("device", USAGE, {
	list: {
		async run(hub) {
			const { devices, more } = record(await hub.request("device.list"), ["devices", "more"]);
			if (!Array.isArray(devices)) throw new Error("Unexpected answer");
			if (devices.length === 0) return hub.say("No device has paired with this hub yet.");
			for (const device of devices) hub.say(described(device));
			if (more === true)
				hub.say(
					"There are more. Devices that can approve come first, then the newest, and revoked ones last.",
				);
		},
	},
	pending: {
		id: "required",
		async run(hub, id) {
			const { name, sas } = await pending(hub, id);
			hub.say(`This device calls itself ${quoted(name)}.`);
			hub.say(`Its digits: ${plain(sas)}`);
			hub.say("Don't confirm it unless its own screen shows the same digits.");
		},
	},
	confirm: {
		id: "required",
		async run(hub, device) {
			requireTerminal();
			// The digits stay out of sight here: typing them from the device is the comparison.
			const { name } = await pending(hub, device);
			hub.say(
				`This lets the device that calls itself ${quoted(name)} read your messages and write drafts. It can't approve or send.`,
			);
			await withAnswers([AGREEMENT, DEVICE_DIGITS, PIN], (_yes, sas, pin) =>
				hub.request("device.confirm", { device, sas, pin }),
			);
			hub.say("Confirmed.");
		},
	},
	revoke: {
		id: "required",
		async run(hub, device) {
			requireTerminal();
			hub.say(
				"This ends the device's access and closes its connections. Messages it approved that haven't been sent need approval again.",
			);
			const answer = await withAnswers([AGREEMENT], () => hub.request("device.revoke", { device }));
			const { revoked, reapproval } = record(answer, ["revoked", "reapproval"]);
			hub.say(
				revoked === true
					? `Revoked. Messages that need approval again: ${Number(reapproval)}.`
					: "It was revoked before.",
			);
		},
	},
});
