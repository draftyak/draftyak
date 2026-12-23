import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RESOURCE_FOLDER } from "../src/overlay.ts";
import { hostTarget } from "../src/targets.ts";

const templates = path.resolve(import.meta.dirname, "../templates");
const read = (name: string): string => readFileSync(path.join(templates, name), "utf8");

describe("the Windows installer hook", () => {
	const source = read("hooks.nsh");
	const code = source.replace(/^\s*;.*\n/gm, "");
	const outside = code.replace(/^!macro [\s\S]*?^!macroend$/gm, "");

	// A macro's lines, with the lines of this file's own macros in place of their calls.
	function macro(name: string): string {
		const body = new RegExp(`^!macro ${name}\\b.*\\n([\\s\\S]*?)^!macroend$`, "m").exec(code)?.[1];
		if (body === undefined) throw new Error(`no macro ${name}`);
		return body.replace(/^ *!insertmacro (DRAFTYAK_\w+).*\n/gm, (_, inner: string) => macro(inner));
	}

	function expectInOrder(text: string, parts: readonly string[]): void {
		let from = 0;
		for (const part of parts) {
			const at = text.indexOf(part, from);
			expect(at, `${part} after position ${from}`).toBeGreaterThanOrEqual(from);
			from = at + part.length;
		}
	}

	it("installs outside the app's data folder, whatever the letter case", () => {
		// apps/app names the folder in this file, which is not in this repository yet.
		const profile = path.resolve(templates, "../../../apps/app/src-tauri/src/profile.rs");
		const app = existsSync(profile) ? readFileSync(profile, "utf8") : "";
		const name = /DEFAULT_DIRECTORY: &str = "(.+?)"/.exec(app)?.[1] ?? "draftyak";
		const data = /^!define DRAFTYAK_DATA "(.+)"$/m.exec(code)?.[1];
		expect(data).toBe(`$LOCALAPPDATA\\${name}`);

		const choice = macro("SetContext");
		const chosen = /StrCpy \$INSTDIR "(.+)"/.exec(choice)?.[1];
		const program = `${chosen}\\`.replace("$" + "{PRODUCTNAME}", "DraftYak").toLowerCase();
		const store = `${data}\\`.toLowerCase();
		expect(program).toMatch(/^\$localappdata\\/);
		expect(program.startsWith(store)).toBe(false);
		expect(store.startsWith(program)).toBe(false);

		expectInOrder(code, ["!ifmacrondef SetContext", "!macroundef SetContext", "!macro SetContext"]);
		expectInOrder(choice, [
			"SetShellVarContext current",
			"SetRegView 64",
			'{If} $INSTDIR == "$' + '{PLACEHOLDER_INSTALL_DIR}"',
			// An earlier install stays where it is.
			'ReadRegStr $INSTDIR SHCTX "$' + '{MANUPRODUCTKEY}" ""',
			'{If} $INSTDIR == ""',
			"StrCpy $INSTDIR ",
		]);
	});

	it("refuses the data folder before anything else, and leaves what is in it", () => {
		expectInOrder(macro("NSIS_HOOK_PREINSTALL"), [
			'{If} $INSTDIR == "$' + '{DRAFTYAK_DATA}"',
			// Windows keeps the folder that a program works in.
			'SetOutPath "$TEMP"\n',
			'RMDir "$INSTDIR"\n',
			"Abort ",
			"--shutdown-hub",
		]);
	});

	it("empties the runtime folder after the check, and deletes nothing else", () => {
		const runtime = `RMDir /r "$INSTDIR\\${RESOURCE_FOLDER}"`;
		expectInOrder(macro("CheckIfAppIsRunning"), ["Abort ", "{Loop}", runtime]);
		// Without /r, NSIS removes an empty folder only.
		expect(code.match(/\b(?:RMDir|Delete|Rename)\b.*/gi)).toEqual(['RMDir "$INSTDIR"', runtime]);
	});

	it("skips a first install, else asks the installed program to stop and waits for it", () => {
		expectInOrder(macro("NSIS_HOOK_PREINSTALL"), [
			'StrCpy $R0 "$INSTDIR\\$' + '{MAINBINARYNAME}.exe"',
			'{FileExists} "$R0"',
			'StrCpy $R0 ""',
			'{If} $R0 != ""',
			"StrCpy $R1 '\"$R0\" --shutdown-hub'",
			"kernel32::CreateProcess(t R0, t R1,",
			"kernel32::WaitForSingleObject(p r4, i $" + "{DRAFTYAK_STOP_LIMIT_MS})",
			"kernel32::GetExitCodeProcess(p r4, *i .r0)",
			"{If} $0 != 0",
			"Abort ",
		]);
	});

	it("waits longer than the hub's 10-second drain, but not for ever", () => {
		const limit = Number(/^!define DRAFTYAK_STOP_LIMIT_MS (\d+)$/m.exec(code)?.[1]);
		expect(limit).toBeGreaterThan(10_000);
		expect(limit).toBeLessThanOrEqual(60_000);
	});

	it("takes silence, a missing code and any code but 0 as not stopped", () => {
		expectInOrder(macro("DRAFTYAK_STOP_HUB"), [
			"StrCpy $0 0\n",
			"kernel32::CreateProcess(",
			"{If} $3 != 0",
			'StrCpy $0 "no answer in time"',
			"kernel32::WaitForSingleObject(",
			"{If} $3 == 0",
			"kernel32::GetExitCodeProcess(",
			'StrCpy $0 "no exit code"',
			"{ElseIf} $0 != 0",
			'StrCpy $0 "exit code $0"',
		]);
	});

	it("never ends the program, itself or through the template's own check", () => {
		expect(code).not.toMatch(/Terminate|taskkill|kill|RmShutdown|RestartManager|SendMessage/i);
		// nsExec ends what it started when its time is up, and ExecWait has no limit.
		expect(code).not.toMatch(/nsExec|ExecWait|ExecShell|^\s*Exec\b/im);
		expectInOrder(code, ["!macroundef CheckIfAppIsRunning", "!macro CheckIfAppIsRunning "]);
	});

	it("gives up when the program or the bundled Node stays in use", () => {
		const node = `$INSTDIR\\${RESOURCE_FOLDER}\\${hostTarget("win32", "x64").node}`;
		expect(code).toContain(`!insertmacro DRAFTYAK_IN_USE "${node}"`);
		expectInOrder(macro("CheckIfAppIsRunning"), [
			'FileOpen $1 "$' + '{file}" a',
			"{Errors}",
			"StrCpy $0 1",
			"{ExitDo}",
			"{If} $2 <= 0",
			"Abort ",
			"Sleep ",
		]);
	});

	it("asks before an uninstall too, and still removes an install that cannot answer", () => {
		const uninstall = macro("NSIS_HOOK_PREUNINSTALL");
		expect(uninstall).toContain("--shutdown-hub");
		expect(uninstall).not.toContain("Abort");
	});

	it("passes Windows a STARTUPINFO of the size it declares", () => {
		const fields = /'\*\(i (\d+), ([^)]*)\) p \.r1'/.exec(code);
		const members = fields?.[2]?.split(", ") ?? [];
		expect(members.every((member) => /^[ip] 0$/.test(member))).toBe(true);
		expect(Number(fields?.[1])).toBe(4 * (1 + members.length));
		expect(Number(fields?.[1])).toBe(68);
	});

	it("uses the template's names only inside macros, and closes every block", () => {
		expect(outside).not.toMatch(
			/PRODUCTNAME|MAINBINARYNAME|MANUPRODUCTKEY|UNINSTKEY|PLACEHOLDER_INSTALL_DIR/,
		);
		const count = (pattern: RegExp): number => code.match(pattern)?.length ?? 0;
		expect(count(/^!macro /gm)).toBe(count(/^!macroend$/gm));
		expect(count(/^!if/gm)).toBe(count(/^!endif$/gm));
		expect(count(/^ *\$\{If(?:Not)?\} /gm)).toBe(count(/^ *\$\{EndIf\}$/gm));
		expect(count(/^ *\$\{Do\}$/gm)).toBe(count(/^ *\$\{Loop\}$/gm));
	});

	it("is plain ASCII, and was written against the bundler of this Tauri CLI", () => {
		expect(source).toMatch(/^[\n -~]+$/);
		// The file replaces macros of the bundler's template: read the new template on an update.
		const manifest = createRequire(import.meta.url)("@tauri-apps/cli/package.json");
		expect(manifest.version).toBe("2.12.3");
	});
});

// Git for Windows, which checked this file out, brings a POSIX shell.
const sh =
	process.platform === "win32"
		? path.resolve(
				execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(),
				"../../../usr/bin/sh.exe",
			)
		: "/bin/sh";

function run(args: readonly string[]) {
	// With no PATH, a script that needs a program outside the shell fails.
	const env = { PATH: "", SystemRoot: process.env.SystemRoot ?? "" };
	const { status, stdout, stderr } = spawnSync(sh, args, { encoding: "utf8", env });
	return { status, stdout, stderr };
}

describe.each([
	{
		name: "deb-preinst.sh",
		silent: [["install"], ["install", "0.1.0"], ["upgrade", "0.1.0", "0.2.0"], ["abort-upgrade"]],
		spoken: [],
	},
	{
		name: "deb-postinst.sh",
		silent: [["configure"], ["configure", ""], ["abort-upgrade", "0.2.0"], ["triggered", "x"]],
		spoken: [["configure", "0.1.0"]],
	},
	{
		name: "deb-prerm.sh",
		silent: [
			["upgrade", "0.2.0"],
			["failed-upgrade", "0.1.0", "0.2.0"],
			["deconfigure", "in-favour", "other"],
		],
		spoken: [["remove"], ["remove", "in-favour", "other"]],
	},
])("$name", ({ name, silent, spoken }) => {
	const script = path.join(templates, name);

	it("is valid POSIX shell", () => {
		expect(read(name)).toMatch(/^#!\/bin\/sh\n(?:#.*\n)+set -e\n/);
		expect(run(["-n", script])).toEqual({ status: 0, stdout: "", stderr: "" });
	});

	it("does the same when dpkg runs it again", () => {
		for (const args of [...silent, ...spoken]) {
			const first = run([script, ...args]);
			expect(first, args.join(" ")).toMatchObject({ status: 0, stderr: "" });
			expect(run([script, ...args]), args.join(" ")).toEqual(first);
		}
	});

	it("speaks only when there is something to know", () => {
		for (const args of silent) expect(run([script, ...args]).stdout, args.join(" ")).toBe("");
		for (const args of spoken)
			expect(run([script, ...args]).stdout, args.join(" ")).toMatch(/^.*DraftYak.*\n$/);
	});

	it("refuses an action that dpkg does not have", () => {
		for (const args of [[], ["purge-all"]])
			expect(run([script, ...args])).toMatchObject({ status: 1, stdout: "" });
	});

	it("never tries to reach a person's session", () => {
		expect(read(name)).not.toMatch(
			/\b(?:su|sudo|runuser|loginctl|machinectl|systemctl|systemd-run|dbus-send|gdbus|busctl)\b/,
		);
		expect(read(name)).not.toMatch(/\/run\/user|\/home\/|DISPLAY|DBUS|XDG_|\bp?kill|killall/);
	});
});
