import { afterEach, describe, expect, it } from "vitest";
import { main } from "../src/main.ts";
import { type FakeHub, type FakeHubOptions, fakeHub } from "./fake-hub.ts";
import { type FakeTerminal, fakeTerminal } from "./fake-terminal.ts";

const ID = "01JB0000000000000000000001";
const PIN = "918273";
const SAS = "424242";
const CODE = "ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567";
const AGREE = "Type yes to go on, or no to stop: ";
const ESCAPE = "\x1b";
const PENDING = {
	device: ID,
	name: `DYTEST "phone"${ESCAPE}[2J\n\u202e`,
	sas: SAS,
	transportSpkiSha256: "x",
	signingKey: "y",
};

const RECOVERY = {
	id: ID,
	state: "waiting",
	startedAt: 1,
	remainingMs: 86_400_000,
	lapsesAt: 2,
};
const NOT_YET = "This version can't complete it: no command lets a new device pair yet.";

let hub: FakeHub | undefined;
let terminal: FakeTerminal | undefined;

async function open(
	results: Readonly<Record<string, object | string>> = {},
	options: FakeHubOptions = {},
): Promise<FakeHub> {
	hub = await fakeHub({
		answer(command) {
			const result = results[command];
			return typeof result === "object"
				? { v: 1, ok: true, result }
				: { v: 1, ok: false, code: result ?? "REQUEST_REFUSED" };
		},
		...options,
	});
	return hub;
}

/** Runs one command; without answers there is no terminal. */
async function run(words: readonly string[], answers?: readonly string[], early?: string) {
	terminal = fakeTerminal(answers, early);
	try {
		const exit = await main(words);
		const { typed, shown, out, raw } = terminal;
		expect(out()).toBe("");
		expect(raw()).toBe(false);
		for (const bytes of typed) expect(bytes.every((byte) => byte === 0)).toBe(true);
		for (const name of ["data", "end", "error"]) expect(process.stdin.listenerCount(name)).toBe(0);
		return { exit, text: shown(), questions: terminal.questions() };
	} finally {
		terminal.restore();
		terminal = undefined;
	}
}

afterEach(async () => {
	terminal?.restore();
	terminal = undefined;
	await hub?.close();
	hub = undefined;
});

describe("the hub commands' arguments", () => {
	it.each(["status", "cancel", "device", "recovery"])("explains %s", async (name) => {
		for (const word of ["--help", "-h"]) {
			const { exit, text } = await run([name, word]);
			expect(exit).toBe(0);
			expect(text).toContain(`Usage: draftyak ${name} `);
			expect(text).toContain("--data-dir names the folder");
			expect(text.endsWith("\n")).toBe(true);
		}
	});

	it("says in the help that a recovery can't be finished yet and that nothing shows an id", async () => {
		const { text } = await run(["recovery", "--help"]);
		expect(text).toContain("A recovery can't be finished yet");
		expect(text).toContain("The lost device has to be revoked first");
		for (const name of ["device", "recovery"])
			expect((await run([name, "--help"])).text).toContain(
				"Nothing shows a device's id yet, neither the app nor a command.\n",
			);
	});

	it("takes nothing but its own words, and never a secret", async () => {
		const { folder, received } = await open();
		const at = ["--data-dir", folder];
		const wrong = [
			["status"],
			["status", "--data-dir"],
			["status", "--data-dir", ""],
			["status", "now", ...at],
			["status", ...at, ...at],
			["status", "--help", ...at],
			["cancel", ...at],
			["cancel", ID.toLowerCase(), ...at],
			["cancel", "DYTEST-PRIVATE", ...at],
			["cancel", ID, ID, ...at],
			["device", ...at],
			["device", "confirm", ...at],
			["device", "approve", ID, ...at],
			["device", "constructor", ID, ...at],
			["device", "", ID, ...at],
			["device", "confirm", ID, SAS, PIN, ...at],
			["device", "confirm", ID, `--pin=${PIN}`, ...at],
			["device", "confirm", ID, "--pin", PIN, ...at],
			["device", "confirm", ID, "--yes", ...at],
			["device", "revoke", ID, "yes", ...at],
			["recovery", "start", CODE, ...at],
			["recovery", "start", "--code", CODE, ...at],
			["recovery", "status", ID, ...at],
			["recovery", "complete", ...at],
			["recovery", "complete", ID, SAS, CODE, ...at],
		];
		for (const words of wrong) {
			const { exit, text, questions } = await run(words, []);
			expect({ words, exit }).toEqual({ words, exit: 2 });
			expect(text).toMatch(/^Usage: draftyak /);
			for (const secret of [PIN, SAS, CODE, ID, folder, "DYTEST-PRIVATE"])
				expect(text).not.toContain(secret);
			expect(questions).toBe(0);
		}
		expect(received()).toBe(0);
	});
});

describe("the hub commands' questions", () => {
	const at = () => ["--data-dir", hub?.folder ?? ""];

	it("asks nobody without a terminal", async () => {
		const { received } = await open({ "device.pending": PENDING, status: {} });
		for (const words of [
			["device", "confirm", ID],
			["device", "revoke", ID],
			["recovery", "start"],
			["recovery", "complete", ID],
		]) {
			const { exit, text } = await run([...words, ...at()]);
			expect(exit).toBe(1);
			expect(text).toMatch(/^This command asks questions, so it needs a terminal\./);
		}
		expect(received()).toBe(0);
	});

	it("shows what it asks for, but no PIN and nothing a terminal would act on", async () => {
		const { requests } = await open({ "device.pending": PENDING, "device.confirm": {} });
		const { exit, text, questions } = await run(
			["device", "confirm", ID, ...at()],
			["YES\r", `4 2 9\x7f4242\r`, `${PIN}\n`],
		);
		expect({ exit, questions }).toEqual({ exit: 0, questions: 3 });
		expect(text).toContain(`calls itself "DYTEST 'phone'?[2J??"`);
		expect(text).not.toContain(ESCAPE);
		expect(text).toContain("It can't approve or send.");
		expect(text).toContain("The six digits on that device: 429\b \b4242\n");
		expect(text).toContain("PIN (not shown): \n");
		expect(text).not.toContain(PIN);
		expect(requests).toEqual([
			{ command: "device.pending", input: { device: ID } },
			{ command: "device.confirm", input: { device: ID, sas: SAS, pin: PIN } },
		]);
	});

	it("never shows what was typed ahead", async () => {
		const { requests } = await open({ "device.pending": PENDING, "device.confirm": {} });
		const answers = ["yes\r", `${SAS}\r`, `${PIN}\r`];
		for (const [typed, early] of [
			// A PIN right after the digits counts; ahead of a question that shows its answer it is dropped.
			[["yes\r", `${SAS}\r${PIN}\r`, ""], ""],
			[[`yes\r${PIN}\r`, `${SAS}\r`, `${PIN}\r`], ""],
			[answers, `${PIN}\r`],
			[answers, PIN],
		] as const) {
			const { exit, text, questions } = await run(["device", "confirm", ID, ...at()], typed, early);
			expect({ exit, questions }).toEqual({ exit: 0, questions: 3 });
			expect(text).not.toContain(PIN);
			expect(text).toContain(`${AGREE}yes\nThe six digits on that device: ${SAS}\n`);
		}
		const confirmed = requests.filter(({ command }) => command === "device.confirm");
		expect(confirmed.map(({ input }) => input)).toEqual(
			Array(4).fill({ device: ID, sas: SAS, pin: PIN }),
		);
	});

	it.each([
		["Enter pressed twice after yes", ["yes\r\r", `${SAS}\r`, `${PIN}\r`], ""],
		["the second Enter after yes a moment later", ["yes\r", `\r${SAS}\r`, `${PIN}\r`], ""],
		["Enter pressed twice after the digits", ["yes\r", `${SAS}\r\r`, `${PIN}\r`], ""],
		["the second Enter after the digits later", ["yes\r", `${SAS}\r`, `\r${PIN}\r`], ""],
		["lines that end with CR LF", ["yes\r\n", `${SAS}\r\n`, `${PIN}\r\n`], "\r\n"],
		["an answer that was wiped again", ["yes\r", `4\x7f\r${SAS}\r`, `9\x7f\r${PIN}\r`], ""],
	])("takes no empty line for an answer: %s", async (_name, answers, early) => {
		const { requests } = await open({ "device.pending": PENDING, "device.confirm": {} });
		const { exit, text, questions } = await run(["device", "confirm", ID, ...at()], answers, early);
		expect({ exit, questions }).toEqual({ exit: 0, questions: 3 });
		expect(text).not.toContain(PIN);
		expect(text.endsWith("PIN (not shown): \nConfirmed.\n")).toBe(true);
		expect(requests.at(-1)?.input).toEqual({ device: ID, sas: SAS, pin: PIN });
	});

	it("waits for the recovery code when Enter was pressed before its prompt", async () => {
		const { requests } = await open({
			status: { locked: false, version: "1.0.0", recovery: null },
			"recovery.start": RECOVERY,
		});
		for (const early of ["\r", "\r\n", "\n\n"])
			expect(await run(["recovery", "start", ...at()], [`${CODE}\r\n`], early)).toMatchObject({
				exit: 0,
				questions: 1,
			});
		const started = requests.filter(({ command }) => command === "recovery.start");
		expect(started.map(({ input }) => input)).toEqual(Array(3).fill({ code: CODE }));
	});

	it("asks for the yes again when it was mistyped, and shows no PIN typed there", async () => {
		const { requests } = await open({ "device.pending": PENDING, "device.confirm": {} });
		const { exit, text, questions } = await run(
			["device", "confirm", ID, ...at()],
			["yess\r", `${PIN}\r`, "\r", "y\r\n", "Yes\r", `${SAS}\r`, `${PIN}\r`],
		);
		expect({ exit, questions }).toEqual({ exit: 0, questions: 7 });
		expect(text).toContain(
			`${AGREE}yess\n${AGREE}????\n${AGREE}\n${AGREE}y\n${AGREE}Yes\nThe six digits `,
		);
		expect(text).not.toContain(PIN.slice(0, 2));
		expect(requests.at(-1)?.input).toEqual({ device: ID, sas: SAS, pin: PIN });
	});

	it("gives the terminal back and does nothing after Ctrl+C or Ctrl+D", async () => {
		const { requests } = await open({ "device.pending": PENDING, "device.confirm": {} });
		for (const key of ["\x03", "\x04"])
			for (const [answers, early] of [
				[[key], ""],
				[[key], "\r"],
				[["maybe\r", key], ""],
				[["yes\r", `\r${key}`], ""],
				[["yes\r", `${SAS}\r\r`, key], ""],
				[[""], `yes\r${key}`],
				[["yes\r", `42${key}\r`], ""],
				[["yes\r", `${SAS}\r`, `${PIN}${key}`], ""],
				[["yes\r", `${SAS}\r${PIN}\r${key}`], ""],
			] as const) {
				const { exit, text, questions } = await run(
					["device", "confirm", ID, ...at()],
					answers,
					early,
				);
				expect({ exit, questions }).toEqual({ exit: 1, questions: answers.length });
				expect(text.endsWith("\nStopped. Nothing was changed.\n")).toBe(true);
				expect(text).not.toContain(PIN);
			}
		expect(requests.map(({ command }) => command)).toEqual(Array(18).fill("device.pending"));
	});

	it("gives the terminal back when the hub goes away", async () => {
		const { requests } = await open(
			{},
			{
				answer: (command) =>
					command === "device.pending" ? { v: 1, ok: true, result: PENDING } : undefined,
			},
		);
		const { exit, text } = await run(
			["device", "confirm", ID, ...at()],
			["yes\r", `${SAS}\r`, `${PIN}\r`],
		);
		expect(exit).toBe(1);
		expect(
			text.endsWith("\nThe hub gave no proper answer. Look what happened before you try again.\n"),
		).toBe(true);
		expect(requests).toHaveLength(2);
	});

	it("refuses an answer of the wrong kind, but only after the last question", async () => {
		const { requests } = await open({ "device.pending": PENDING, "device.confirm": {} });
		for (const [sas, pin] of [
			["12345", PIN],
			["1234567", PIN],
			["12345a", PIN],
			[SAS, "12345"],
			[SAS, "1".repeat(65)],
			[SAS, '12345"'],
			[SAS, "12345\u00e9"],
		]) {
			const { exit, text, questions } = await run(
				["device", "confirm", ID, ...at()],
				["yes\r", `${sas}\r`, `${pin}\r`],
			);
			expect({ exit, questions }).toEqual({ exit: 1, questions: 3 });
			expect(text.endsWith("\nThat isn't what was asked for. Nothing was changed.\n")).toBe(true);
		}
		expect(requests.every(({ command }) => command === "device.pending")).toBe(true);
	});

	it("does nothing without a typed yes", async () => {
		const { requests } = await open({ "device.pending": PENDING });
		for (const words of [
			["device", "confirm", ID],
			["device", "revoke", ID],
			["recovery", "complete", ID],
		])
			for (const answers of [["no\r"], ["NO\r\n"], ["\r", "n\r", "yess\r", "noo\r", "no\r"]]) {
				const { exit, text, questions } = await run([...words, ...at()], answers);
				expect({ exit, questions }).toEqual({ exit: 1, questions: answers.length });
				expect(text.endsWith("\nNothing was changed.\n")).toBe(true);
			}
		expect(requests.every(({ command }) => command === "device.pending")).toBe(true);
	});

	it("sends the recovery code as it was typed and shows none of it", async () => {
		const { requests } = await open({
			status: { locked: false, version: "1.0.0", recovery: null },
			"recovery.start": RECOVERY,
			"device.pending": PENDING,
			"recovery.complete": {},
		});
		const start = await run(["recovery", "start", ...at()], [`${CODE}\r`]);
		expect(start).toMatchObject({ exit: 0, questions: 1 });
		expect(start.text).toContain(`${NOT_YET} To stop it, use draftyak recovery cancel.\n`);
		expect(start.text).toContain("Its wait is over once the hub has run for another 24 h 0 min.");
		const complete = await run(
			["recovery", "complete", ID, ...at()],
			["yes\r", `${SAS}\r`, `${CODE}\r`],
		);
		expect(complete).toMatchObject({ exit: 0, questions: 3 });
		for (const { text } of [start, complete]) expect(text).not.toMatch(/ABCD|EFGH|4567/);
		expect(requests).toEqual([
			{ command: "status", input: {} },
			{ command: "recovery.start", input: { code: CODE } },
			{ command: "device.pending", input: { device: ID } },
			{ command: "recovery.complete", input: { device: ID, sas: SAS, code: CODE } },
		]);
	});

	it("starts no second recovery", async () => {
		const recovery = { ...RECOVERY, state: "ready", remainingMs: 0 };
		const { requests } = await open({ status: { locked: false, version: "1", recovery } });
		expect(await run(["recovery", "start", ...at()], [])).toEqual({
			exit: 0,
			text: `A recovery is under way and its wait is over. ${NOT_YET}\n`,
			questions: 0,
		});
		expect(requests).toHaveLength(1);
	});
});

describe("the hub commands' refusals", () => {
	it("explains a known code and never shows another", async () => {
		const explained = [
			["PIN_LOCKED", "Too many wrong PINs. Wait before you try again.\n"],
			["OUTBOX_UNKNOWN", "The hub doesn't know this message.\n"],
			["TIMED_OUT", "The hub took too long. Look what happened before you try again.\n"],
			[`${ESCAPE}[2J DYTEST`, "The hub refused or couldn't do this.\n"],
			["__proto__", "The hub refused or couldn't do this.\n"],
			["toString", "The hub refused or couldn't do this.\n"],
		] as const;
		for (const [code, text] of explained) {
			const { folder } = await open({ "outbox.cancel": code });
			expect(await run(["cancel", ID, "--data-dir", folder])).toEqual({
				exit: 1,
				text,
				questions: 0,
			});
			await hub?.close();
		}
	});

	it("says when a message is past cancelling", async () => {
		for (const [state, text] of [
			["SENDING", "This message is already being sent, so it can't be cancelled.\n"],
			["RETRY_WAIT", "This message is already being sent, so it can't be cancelled.\n"],
			[
				"UNKNOWN",
				"The hub doesn't know whether this message went out, so it can't be cancelled here.\n",
			],
			["SENT", "This message isn't waiting to be sent any more.\n"],
		] as const) {
			const { folder } = await open({ "outbox.cancel": { cancelled: false, state } });
			expect(await run(["cancel", ID, "--data-dir", folder])).toMatchObject({ exit: 1, text });
			await hub?.close();
		}
	});

	it("reports an answer it doesn't understand as a failure", async () => {
		const { folder } = await open({ "outbox.cancel": { cancelled: true } });
		expect(await run(["cancel", ID, "--data-dir", folder])).toEqual({
			exit: 1,
			text: "Command refused.\n",
			questions: 0,
		});
	});
});
