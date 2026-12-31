import { afterEach, expect, it, vi } from "vitest";
import { PIN, RECOVERY_CODE, withAnswers } from "../src/control/terminal.ts";
import { type FakeTerminal, fakeTerminal } from "./fake-terminal.ts";

const CODE = "ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567";
let terminal: FakeTerminal | undefined;

afterEach(() => {
	terminal?.restore();
	terminal = undefined;
});

it.each(["settles", "fails"])("erases the typed answers once the work %s", async (end) => {
	terminal = fakeTerminal(["918273\r", `${CODE}\r`]);
	let seen: Buffer[] = [];
	const work = withAnswers([PIN, RECOVERY_CODE], async (...answers) => {
		seen = answers;
		expect(terminal?.raw()).toBe(false);
		expect(answers.map(String)).toEqual(["918273", CODE]);
		if (end === "fails") throw new Error("DYTEST work failed");
		return "done";
	});
	if (end === "fails") await expect(work).rejects.toThrow("DYTEST work failed");
	else expect(await work).toBe("done");
	expect(seen).toEqual([Buffer.alloc(6), Buffer.alloc(39)]);
	expect(terminal.shown()).not.toMatch(/918273|ABCD/);
});

it.each([
	["end", 1, ""],
	["end", 2, ""],
	["end", 1, "\r"],
	["end", 2, "\r\n"],
	["error", 1, ""],
	["error", 2, ""],
	["error", 1, "\n"],
	["error", 2, "\r"],
] as const)(
	"gives the terminal back on its %s event at question %i after %j",
	async (event, at, line) => {
		const answers = at === 1 ? [line] : ["918273\r", line];
		terminal = fakeTerminal(answers);
		const { questions, raw, typed } = terminal;
		const asked = withAnswers([PIN, RECOVERY_CODE], async () => expect.unreachable("no answer"));
		await vi.waitFor(() => {
			expect(questions()).toBe(at);
			expect(typed).toHaveLength(answers.filter((text) => text !== "").length);
		});
		expect(raw()).toBe(true);
		process.stdin.emit(event, new Error("DYTEST terminal lost"));
		await expect(asked).rejects.toMatchObject({ code: "INTERRUPTED" });
		expect(raw()).toBe(false);
		for (const name of ["data", "end", "error"]) expect(process.stdin.listenerCount(name)).toBe(0);
		for (const bytes of typed) expect(bytes).toEqual(Buffer.alloc(bytes.length));
	},
);

it.each(["stdin", "stderr"] as const)("asks nobody when %s is no terminal", async (name) => {
	terminal = fakeTerminal(["918273\r"]);
	Object.defineProperty(process[name], "isTTY", { value: false, configurable: true });
	const asked = withAnswers([PIN], async () => expect.unreachable("nobody was asked"));
	await expect(asked).rejects.toMatchObject({ code: "NO_TERMINAL" });
	expect(terminal.questions()).toBe(0);
});
