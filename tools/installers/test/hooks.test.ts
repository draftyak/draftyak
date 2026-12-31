import { execFileSync, spawnSync } from "node:child_process";
import {
	closeSync,
	constants,
	existsSync,
	lstatSync,
	mkdtempSync,
	openSync,
	readFileSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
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
		const app = path.resolve(templates, "../../../apps/app");
		// apps/app decides the name, and it is not in this repository yet.
		const name = existsSync(app)
			? /DEFAULT_DIRECTORY: &str = "(.+?)"/.exec(
					readFileSync(path.join(app, "src-tauri/src/profile.rs"), "utf8"),
				)?.[1]
			: "draftyak";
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

	it("sets the whole runtime folder aside before any file changes, then deletes it", () => {
		const runtime = `$INSTDIR\\${RESOURCE_FOLDER}`;
		const rename = `Rename "${runtime}" "${runtime}.old"`;
		const removal = `RMDir /r "${runtime}.old"`;
		expectInOrder(macro("CheckIfAppIsRunning"), [
			`{FileExists} "${runtime}\\*.*"`,
			// Nothing can take a name that an earlier run left behind.
			removal,
			"ClearErrors",
			rename,
			"{Errors}",
			"StrCpy $0 1",
			"{ExitDo}",
			"Abort ",
			"{Loop}",
			removal,
		]);
		// Without /r, NSIS removes an empty folder only.
		expect(code.match(/\b(?:RMDir|Delete|Rename)\b.*/gi)).toEqual([
			removal,
			rename,
			'RMDir "$INSTDIR"',
			removal,
		]);
	});

	it("finds an earlier install in the registry when the chosen folder has none", () => {
		expectInOrder(macro("DRAFTYAK_FIND_INSTALLED"), [
			'ReadRegStr $R2 SHCTX "$' + '{MANUPRODUCTKEY}" ""\n',
			'{If} $R2 == ""\n',
			"StrCpy $R2 $INSTDIR\n",
			// The folder counts even when the program's name is not there.
			"{EndIf}\n",
			'ReadRegStr $R3 SHCTX "$' + '{UNINSTKEY}" "MainBinaryName"\n',
			'{If} $R3 == ""\n',
			'StrCpy $R3 "$' + '{MAINBINARYNAME}.exe"\n',
			"{EndIf}\n",
			'StrCpy $R3 "$R2\\$R3"\n',
			'StrCpy $R0 "$INSTDIR\\$' + '{MAINBINARYNAME}.exe"\n',
			"{IfNot} $" + '{FileExists} "$R0"',
			"StrCpy $R0 $R3\n",
			"{IfNot} $" + '{FileExists} "$R0"',
			'StrCpy $R0 ""\n',
		]);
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
		]);
	});

	it("goes on when the program cannot answer, and leaves the rest to the check for use", () => {
		const install = macro("NSIS_HOOK_PREINSTALL");
		const uninstall = macro("NSIS_HOOK_PREUNINSTALL");
		for (const hook of [install, uninstall]) {
			const [, after] = hook.split("--shutdown-hub");
			expect(after).toMatch(/DetailPrint ".* did not answer \(\$0\)"/);
			expect(after).not.toMatch(/\b(?:Abort|Quit|Return|Goto)\b/);
		}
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

	it("keeps the earlier install for that check, and an uninstall looks at its own files only", () => {
		const [, after] = macro("NSIS_HOOK_PREINSTALL").split('StrCpy $R3 "$R2\\$R3"\n');
		expect(after).toContain("--shutdown-hub");
		expect(after?.match(/(?:StrCpy|ReadRegStr) \$R[234]\b.*|\.R[234]\b/g)).toEqual([
			'StrCpy $R4 "$' + '{DRAFTYAK_HUB_LOCK}"',
		]);
		expectInOrder(macro("NSIS_HOOK_PREUNINSTALL"), [
			'StrCpy $R0 "$INSTDIR\\$' + '{MAINBINARYNAME}.exe"\n',
			"StrCpy $R2 $INSTDIR\n",
			"StrCpy $R3 $R0\n",
			'StrCpy $R4 ""\n',
			"--shutdown-hub",
		]);
	});

	it("finds a hub from any other folder by the file that it keeps open with the data", async () => {
		const file = /^!define DRAFTYAK_HUB_LOCK "\$\{DRAFTYAK_DATA\}\\(.+)"$/m.exec(code)?.[1] ?? "";
		const hub = path.resolve(templates, "../../../apps/hub");
		const { admitDataFolder } = await import(
			pathToFileURL(path.join(hub, "src/kernel/data-directory.ts")).href
		);
		const sqlite = createRequire(path.join(hub, "package.json")).resolve(
			"better-sqlite3-multiple-ciphers/package.json",
		);
		const nativeBinding = path.join(
			path.dirname(sqlite),
			`prebuilds/${process.platform}-${process.arch}.node`,
		);
		const data = realpathSync.native(mkdtempSync(path.join(tmpdir(), "draftyak-hooks-")));
		const running = admitDataFolder(data, { nativeBinding });
		try {
			const lock = path.join(data, ...file.split("\\"));
			expect(lstatSync(lock).isFile()).toBe(true);
			if (process.platform === "win32") {
				// libuv's UV_FS_O_EXLOCK: like NSIS, it shares the file with no other writer.
				const open = () => closeSync(openSync(lock, constants.O_RDWR | 0x10000000));
				expect(open).toThrow("EBUSY");
				running.release();
				expect(open).not.toThrow();
			}
		} finally {
			running.release();
			rmSync(data, { recursive: true, force: true });
		}
	});

	it("gives up while something is in use here or in the earlier install, and says what", () => {
		expectInOrder(macro("DRAFTYAK_IN_USE"), [
			"StrCpy $0 0\n",
			'FileOpen $1 "$' + '{file}" a',
			"{Errors}",
			"StrCpy $0 1",
		]);
		const check = /^!macro CheckIfAppIsRunning .*\n([\s\S]*?)^!macroend$/m.exec(code)?.[1] ?? "";
		const name = "$" + "{productName}";
		const reopened = `${name} is closed now: open it again`;
		const node = `\\${RESOURCE_FOLDER}\\${hostTarget("win32", "x64").node}`;
		expectInOrder(check, [
			"{Do}\n",
			'StrCpy $4 "$' + '{executablePath}"\n',
			'!insertmacro DRAFTYAK_IN_USE "$4"\n',
			"{If} $0 == 0\n",
			"StrCpy $4 $R3\n",
			'!insertmacro DRAFTYAK_IN_USE "$4"\n',
			"{EndIf}\n",
			`StrCpy $3 "${name} is still running. `,
			// Without its file, nothing starts a program that never answers again.
			'end it in Task Manager, remove $4 and try again."\n',
			"{If} $0 == 0\n",
			`StrCpy $3 "The Node inside ${name} is in use, for example by a draftyak command in a terminal. `,
			reopened,
			`!insertmacro DRAFTYAK_IN_USE "$INSTDIR${node}"\n`,
			"{If} $0 == 0\n",
			`!insertmacro DRAFTYAK_IN_USE "$R2${node}"\n`,
			"{If} $0 == 0\n",
			`StrCpy $3 "Another copy of ${name} is still running and uses the data in `,
			'!insertmacro DRAFTYAK_IN_USE "$R4"\n',
			"{If} $0 == 0\n",
			`StrCpy $3 "Another program uses $INSTDIR\\${RESOURCE_FOLDER} or a file in it. `,
			reopened,
			"!insertmacro DRAFTYAK_SET_RUNTIME_ASIDE\n",
			"{If} $0 == 0\n",
			"{ExitDo}\n",
			"{If} $2 <= 0\n",
			'Abort "No file was replaced or removed. $3"\n',
			"Sleep ",
			"{Loop}\n",
		]);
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
