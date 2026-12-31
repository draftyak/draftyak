import { PassThrough } from "node:stream";
import { vi } from "vitest";

export interface FakeTerminal {
	/** Everything written to stderr so far. */
	readonly shown: () => string;
	/** Everything written to stdout so far. */
	readonly out: () => string;
	/** True while the terminal echoes nothing and hands over single keys. */
	readonly raw: () => boolean;
	/** How many questions were asked. */
	readonly questions: () => number;
	/** The buffers the command was given, to see that they were erased. */
	readonly typed: readonly Buffer[];
	restore(): void;
}

/**
 * Stands in for the terminal of this process: a person who types the next answer when a question
 * appears, an empty one being nothing at all, and `early` before the first. A real terminal shows
 * what is typed while raw mode is off, so it has to last from the first question to the last answer.
 * Without answers there is no terminal at all, as in a pipe or a script.
 */
export function fakeTerminal(answers?: readonly string[], early = ""): FakeTerminal {
	const input = new PassThrough() as PassThrough & {
		isTTY?: boolean;
		setRawMode(mode: boolean): unknown;
	};
	const waiting = [...(answers ?? [])];
	const typed: Buffer[] = [];
	const lines: string[] = [];
	const output: string[] = [];
	let raw = false;
	let ended = false;
	let questions = 0;
	const type = (text: string): void => {
		if (text === "") return;
		// Once the command listens, and as this very buffer.
		setImmediate(() => {
			const bytes = Buffer.from(text);
			typed.push(bytes);
			input.emit("data", bytes);
		});
	};
	if (answers) input.isTTY = true;
	input.setRawMode = (mode) => {
		if (!answers) throw new Error("DYTEST there is no terminal");
		if (mode && ended) throw new Error("DYTEST raw mode ended between two questions");
		ended ||= !mode;
		raw = mode;
		if (mode) type(early);
		return input;
	};
	const question = (): void => {
		if (!raw) throw new Error("DYTEST a question while the terminal shows what is typed");
		questions += 1;
		const next = waiting.shift();
		if (next === undefined) throw new Error("DYTEST an unexpected question");
		type(next);
	};
	const stdin = Object.getOwnPropertyDescriptor(process, "stdin") as PropertyDescriptor;
	const tty = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
	Object.defineProperty(process, "stdin", { value: input, configurable: true });
	Object.defineProperty(process.stderr, "isTTY", {
		value: answers !== undefined,
		configurable: true,
	});
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation((text) => {
		lines.push(String(text));
		if (String(text).endsWith(": ")) question();
		return true;
	});
	const stdout = vi.spyOn(process.stdout, "write").mockImplementation((text) => {
		output.push(String(text));
		return true;
	});
	return {
		shown: () => lines.join(""),
		out: () => output.join(""),
		raw: () => raw,
		questions: () => questions,
		typed,
		restore() {
			stderr.mockRestore();
			stdout.mockRestore();
			Object.defineProperty(process, "stdin", stdin);
			if (tty) Object.defineProperty(process.stderr, "isTTY", tty);
			else Reflect.deleteProperty(process.stderr, "isTTY");
		},
	};
}
