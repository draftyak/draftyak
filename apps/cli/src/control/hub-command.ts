import path from "node:path";
import type { Command, CommandContext } from "../command-contract.ts";
import { record } from "../records.ts";
import { ControlFailure, type HubInput, requestHub } from "./client.ts";
import { explain } from "./explain.ts";

export interface Hub {
	request(command: string, input?: HubInput): Promise<Readonly<Record<string, unknown>>>;
	say(text: string): void;
}
export interface HubAction {
	/** Set when the id of a device or a message follows. */
	readonly id?: true;
	readonly run: (hub: Hub, id: string) => Promise<void>;
}

/** Both hold until a command lets a new device pair and something shows a device's id. */
export const NOT_COMPLETED_YET =
	"This version can't complete it: no command lets a new device pair yet.";
export const DEVICE_ID_USAGE = `Nothing shows a device's id yet, neither the app nor a command.
`;
export const DATA_DIR_USAGE = `--data-dir names the folder in which this computer's hub keeps its data. It has no default yet.
`;

const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/**
 * A command that talks to the running hub. Its actions are named by their first word, or by "" when
 * there is only one. Exits with 0 when it is done, 1 when it was refused or failed, 2 for wrong use.
 */
export function hubCommand(
	name: string,
	usage: string,
	actions: Readonly<Record<string, HubAction>>,
): Command {
	const run = async (argv: readonly string[], { stderr }: CommandContext): Promise<number> => {
		const words = argv.slice(1);
		if (words.length === 1 && (words[0] === "--help" || words[0] === "-h")) {
			stderr(usage);
			return 0;
		}
		const at = words.indexOf("--data-dir");
		const folder = at === -1 ? undefined : words.splice(at, 2)[1];
		const first = Object.hasOwn(actions, "") ? "" : words.shift();
		const action =
			first !== undefined && Object.hasOwn(actions, first) ? actions[first] : undefined;
		const id = action?.id ? words.shift() : "";
		if (!folder || !action || id === undefined || (action.id && !ULID.test(id)) || words.length) {
			stderr(usage);
			return 2;
		}
		const hub: Hub = {
			request: (command, input) => requestHub(path.resolve(folder), command, input),
			say: (text) => stderr(`${text}\n`),
		};
		try {
			await action.run(hub, id);
			return 0;
		} catch (error) {
			if (!(error instanceof ControlFailure)) throw error;
			hub.say(explain(error.code));
			return 1;
		}
	};
	return Object.freeze({ name, run });
}

/** Text from the hub without anything that a terminal would act on. */
export function plain(text: unknown): string {
	return String(text).replace(/[^\p{L}\p{M}\p{N}\p{P}\p{S} ]/gu, "?");
}
/** The name a device gave itself, which can't end its own quotes. */
export function quoted(name: unknown): string {
	return `"${plain(name).replaceAll('"', "'")}"`;
}

export function recoveryText(value: unknown): string {
	if (value === null) return "No recovery is under way.";
	const { state, remainingMs } = record(value, [
		"id",
		"state",
		"startedAt",
		"remainingMs",
		"lapsesAt",
	]);
	if (state === "ready")
		return `A recovery is under way and its wait is over. ${NOT_COMPLETED_YET}`;
	const minutes = Math.ceil(Number(remainingMs) / 60_000);
	return `A recovery is under way. Its wait is over once the hub has run for another ${Math.floor(minutes / 60)} h ${minutes % 60} min.`;
}
