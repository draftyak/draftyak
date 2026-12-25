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
	/** Set when the id of a device or a message follows, or may follow. */
	readonly id?: "required" | "optional";
	readonly run: (hub: Hub, id: string) => Promise<void>;
}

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
		const given = action?.id && words.shift();
		const id = given ?? (action?.id === "required" ? undefined : "");
		if (
			!folder ||
			!action ||
			id === undefined ||
			(given !== undefined && !ULID.test(given)) ||
			words.length
		) {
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
/** Leaves room for a label on a line of 80: what wraps would look like a line of its own. */
const NAME_CELLS = 60;
function fitted(text: string): string {
	let shown = "";
	let cells = 0;
	for (const character of text) {
		cells += character < "\u1100" ? 1 : 2;
		if (cells > NAME_CELLS) return `${shown}...`;
		shown += character;
	}
	return shown;
}
/**
 * The name a device gave itself. It can't end its own quotes, and what a terminal would draw as
 * nothing, or over its neighbours, becomes a question mark.
 */
export function quoted(name: unknown): string {
	const shown = plain(name)
		.replace(/[\p{Default_Ignorable_Code_Point}\u2800]|(?<=\p{M}{4})\p{M}/gu, "?")
		.replaceAll('"', "'");
	return `"${fitted(shown)}"`;
}
/** A moment as this computer's clock shows it. */
export function localTime(at: unknown): string {
	const time = new Date(Number(at));
	const two = (part: number): string => String(part).padStart(2, "0");
	return `${time.getFullYear()}-${two(time.getMonth() + 1)}-${two(time.getDate())} ${two(time.getHours())}:${two(time.getMinutes())}`;
}

export function recoveryOf(value: unknown): Record<string, unknown> {
	return record(value, ["id", "state", "startedAt", "remainingMs", "lapsesAt"]);
}
export function recoveryText(value: unknown): string {
	if (value === null) return "No recovery is under way.";
	const { state, remainingMs } = recoveryOf(value);
	if (state === "ready") return "A recovery is under way and its wait is over.";
	const minutes = Math.ceil(Number(remainingMs) / 60_000);
	return `A recovery is under way. Its wait is over once the hub has run for another ${Math.floor(minutes / 60)} h ${minutes % 60} min.`;
}
