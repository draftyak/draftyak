import { expect } from "vitest";
import { fakeTerminal } from "../../../cli/test/fake-terminal.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";

requireLoopbackNetworkGuard();
const { main } = await import("@draftyak/cli");

export interface Ran {
	readonly exit: number;
	/** Everything the terminal showed. */
	readonly text: string;
}
/** Runs the real command for the hub of this folder, with a person who types the answers. */
export async function draftyak(
	folder: string,
	words: readonly string[],
	...answers: readonly string[]
): Promise<Ran> {
	const terminal = fakeTerminal(answers.map((answer) => `${answer}\r`));
	try {
		const exit = await main([...words, "--data-dir", folder]);
		const { typed, shown, out, questions } = terminal;
		for (const bytes of typed) expect(bytes.every((byte) => byte === 0)).toBe(true);
		expect(out()).toBe("");
		expect(questions()).toBe(answers.length);
		return { exit, text: shown() };
	} finally {
		terminal.restore();
	}
}
