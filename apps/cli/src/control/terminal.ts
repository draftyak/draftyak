import { ControlFailure } from "./client.ts";

export interface Question {
	readonly prompt: string;
	/** The characters that may be typed; spaces are left out. */
	readonly allowed: string;
	/** Above 0, an empty line is no answer and is passed over. */
	readonly least: number;
	readonly most: number;
	/** Shows what is typed. Never set it for a PIN or a recovery code. */
	readonly echo?: true;
}

const DIGITS = "0123456789";
const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
export const PIN: Question = Object.freeze({
	prompt: "PIN (not shown): ",
	allowed: DIGITS,
	least: 6,
	most: 64,
});
export const RECOVERY_CODE: Question = Object.freeze({
	prompt: "Recovery code (not shown): ",
	allowed: `${LETTERS}234567-`,
	least: 32,
	most: 39,
});
export const DEVICE_DIGITS: Question = Object.freeze({
	prompt: "The six digits on that device: ",
	allowed: DIGITS,
	least: 6,
	most: 6,
	echo: true,
});
/** Asked again until a yes or a no is typed; a no ends the command before the next question. */
export const AGREEMENT: Question = Object.freeze({
	prompt: "Type yes to go on, or no to stop: ",
	allowed: LETTERS,
	least: 0,
	most: 3,
	echo: true,
});

const INTERRUPT = 0x03;
const END = 0x04;
const BACKSPACES: readonly number[] = [0x08, 0x7f];
const RETURNS: readonly number[] = [0x0a, 0x0d];
const SPACE = 0x20;
// Keys typed before the command listened take this long to arrive, so that they count as typed ahead.
const SETTLE_MS = 50;

/** A secret is typed by a person: a pipe, a file or a script never supplies one. */
export function requireTerminal(): void {
	if (process.stdin.isTTY !== true || process.stderr.isTTY !== true)
		throw new ControlFailure("NO_TERMINAL");
}

/** Lets whatever is waiting to be read or to end have its turn. */
const turn = (): Promise<void> => new Promise((resolve) => void setImmediate(resolve));

interface Keyboard {
	/** The next byte that was typed, erased here as it is handed over. */
	next(): Promise<number>;
	/** Erases what was typed and not asked for yet. */
	clear(): void;
}

/**
 * Listens for a whole conversation. The terminal itself shows nothing meanwhile, also between two
 * questions, and is given back however the conversation ends.
 */
async function withKeyboard(talk: (keyboard: Keyboard) => Promise<void>): Promise<void> {
	const input = process.stdin;
	let typed: Buffer = Buffer.alloc(0);
	let stopped = false;
	let arrival = Promise.withResolvers<void>();
	const stop = (): void => {
		stopped = true;
		arrival.resolve();
	};
	const clear = (): void => {
		typed.fill(0);
		typed = typed.subarray(typed.length);
	};
	const onData = (chunk: Buffer): void => {
		const all = Buffer.concat([typed, chunk]);
		chunk.fill(0);
		clear();
		typed = all;
		// Ctrl+C and Ctrl+D count at once, whatever was typed ahead of them.
		if (typed.includes(INTERRUPT) || typed.includes(END)) stop();
		arrival.resolve();
	};
	const next = async (): Promise<number> => {
		while (!stopped && typed.length === 0) {
			arrival = Promise.withResolvers();
			await arrival.promise;
		}
		if (stopped) throw new ControlFailure("INTERRUPTED");
		const byte = typed.readUInt8();
		typed.writeUInt8(0);
		typed = typed.subarray(1);
		return byte;
	};
	try {
		input.on("data", onData).on("end", stop).on("error", stop);
		input.setRawMode(true);
		input.resume();
		await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
		await turn();
		await talk({ next, clear });
	} finally {
		input.pause();
		// Reading has to end first, or Windows would read and show one more line.
		await turn();
		input.setRawMode(false);
		input.off("data", onData).off("end", stop).off("error", stop);
		clear();
	}
}

/** One typed line as bytes; the caller erases them. */
async function ask(question: Question, keyboard: Keyboard): Promise<Buffer> {
	const show = (text: string): void => {
		if (question.echo) process.stderr.write(text);
	};
	// One more than allowed, so that a longer answer refuses instead of being cut.
	const answer = Buffer.alloc(question.most + 1);
	let length = 0;
	// What was typed ahead is never shown: only a question that hides its answer takes it.
	if (question.echo) keyboard.clear();
	process.stderr.write(question.prompt);
	try {
		for (;;) {
			const byte = await keyboard.next();
			if (RETURNS.includes(byte)) {
				// The second Enter, or the LF after a CR, would otherwise answer the next question.
				if (length === 0 && question.least > 0) continue;
				return answer.subarray(0, length);
			}
			if (BACKSPACES.includes(byte)) {
				if (length === 0) continue;
				length -= 1;
				answer[length] = 0;
				show("\b \b");
			} else if (byte !== SPACE && length < answer.length) {
				answer[length] = byte;
				length += 1;
				const character = String.fromCharCode(byte);
				show(question.allowed.includes(character) ? character : "?");
			}
		}
	} catch (error) {
		answer.fill(0);
		throw error;
	} finally {
		process.stderr.write("\n");
	}
}

function fits({ allowed, least, most }: Question, answer: Buffer): boolean {
	return (
		answer.length >= least &&
		answer.length <= most &&
		answer.every((byte) => allowed.includes(String.fromCharCode(byte)))
	);
}

/** Asks until a yes or a no is typed, so that a mistyped yes ends nothing while someone types on. */
async function agree(keyboard: Keyboard): Promise<Buffer> {
	for (;;) {
		const answer = await ask(AGREEMENT, keyboard);
		const word = answer.toString("latin1").toLowerCase();
		if (word === "yes") return answer;
		answer.fill(0);
		if (word === "no") throw new ControlFailure("NOT_AGREED");
	}
}

/**
 * Asks one question after the other, gives the terminal back and does the work with the answers.
 * Every answer is erased in the end.
 */
export async function withAnswers<T>(
	questions: readonly Question[],
	work: (...answers: Buffer[]) => Promise<T>,
): Promise<T> {
	requireTerminal();
	const answers: Buffer[] = [];
	let wrong = false;
	try {
		await withKeyboard(async (keyboard) => {
			for (const question of questions) {
				const answer = await (question === AGREEMENT ? agree(keyboard) : ask(question, keyboard));
				answers.push(answer);
				wrong ||= !fits(question, answer);
			}
		});
		// Not before the last question: whoever types on would type the PIN into the shell.
		if (wrong) throw new ControlFailure("ENTRY_INVALID");
		return await work(...answers);
	} finally {
		for (const answer of answers) answer.fill(0);
	}
}
