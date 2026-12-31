// What a person or a screen reader finds on this computer's screen, asked with the system's own tools:
// UI Automation on Windows, System Events on macOS and AT-SPI on Linux.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const LIMITS = { timeout: 30_000, maxBuffer: 64 * 1024 * 1024 };

export interface Part {
	/** Its label, or the text itself. */
	readonly name: string;
	/** Left, top, width and height on the screen. */
	readonly box: readonly [number, number, number, number];
}

export interface Shown extends Part {
	readonly parts: readonly Part[];
}

export interface Running {
	readonly pid: number;
	readonly parent: number;
	readonly command: string;
}

const WINDOWS = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$element = [System.Windows.Automation.AutomationElement]
$scope = [System.Windows.Automation.TreeScope]
function Get-Part($one) {
	$box = $one.Current.BoundingRectangle
	if ($box.IsEmpty) { $box = New-Object System.Windows.Rect 0, 0, 0, 0 }
	@{ name = [string]$one.Current.Name; box = @([int]$box.X, [int]$box.Y, [int]$box.Width, [int]$box.Height) }
}
$own = New-Object System.Windows.Automation.PropertyCondition $element::ProcessIdProperty, ([int]$env:SHOWN_BY)
$shown = foreach ($window in $element::RootElement.FindAll($scope::Children, $own)) {
	$part = Get-Part $window
	$inside = $window.FindAll($scope::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
	$part.parts = @($inside | ForEach-Object { Get-Part $_ })
	$part
}
ConvertTo-Json -Compress -Depth 5 -InputObject @($shown)
`;

const MACOS = `
function run([id]) {
	const own = Application("System Events").processes.whose({ unixId: Number(id) });
	if (own.length === 0) return "[]";
	const read = (element, names) => {
		for (const name of names) {
			try {
				const found = element[name]();
				if (found) return found;
			} catch {}
		}
		return "";
	};
	const part = (element) => ({
		name: String(read(element, ["name", "description", "value"])),
		box: [...(read(element, ["position"]) || [0, 0]), ...(read(element, ["size"]) || [0, 0])],
	});
	const shown = own[0].windows().map((window) => ({
		...part(window),
		parts: window.entireContents().map(part),
	}));
	return JSON.stringify(shown);
}
`;

const LINUX = `
import json, sys
import gi

gi.require_version("Atspi", "2.0")
from gi.repository import Atspi


def part(node):
    length = Atspi.Text.get_character_count(node) if node.get_text_iface() else 0
    name = node.get_name() or (Atspi.Text.get_text(node, 0, length) if length else "")
    place = node.get_component_iface()
    box = place.get_extents(Atspi.CoordType.SCREEN) if place else None
    return {"name": name, "box": [box.x, box.y, box.width, box.height] if box else [0, 0, 0, 0]}


def inside(node, depth=0):
    for index in range(node.get_child_count() if depth < 60 else 0):
        child = node.get_child_at_index(index)
        if child is not None:
            yield part(child)
            yield from inside(child, depth + 1)


shown = []
desktop = Atspi.get_desktop(0)
for index in range(desktop.get_child_count()):
    program = desktop.get_child_at_index(index)
    if program is not None and program.get_process_id() == int(sys.argv[1]):
        for number in range(program.get_child_count()):
            window = program.get_child_at_index(number)
            shown.append({**part(window), "parts": list(inside(window))})
print(json.dumps(shown))
`;

async function powershell(script: string, variables: NodeJS.ProcessEnv = {}): Promise<string> {
	const encoded = Buffer.from(script, "utf16le").toString("base64");
	const args = ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded];
	const env = { ...process.env, ...variables };
	const { stdout } = await run("powershell.exe", args, { ...LIMITS, env });
	return stdout;
}

/** The windows that a process shows now, each with everything in it. */
export async function windowsOf(pid: number): Promise<readonly Shown[]> {
	const id = String(pid);
	if (process.platform === "win32") return JSON.parse(await powershell(WINDOWS, { SHOWN_BY: id }));
	const [command, args] =
		process.platform === "darwin"
			? ["osascript", ["-l", "JavaScript", "-e", MACOS, id]]
			: ["python3", ["-c", LINUX, id]];
	return JSON.parse((await run(command, args, LIMITS)).stdout);
}

export async function processes(): Promise<readonly Running[]> {
	if (process.platform === "win32") {
		const script =
			"ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process | ForEach-Object { @{ pid = $_.ProcessId; parent = $_.ParentProcessId; command = [string]$_.CommandLine } })";
		return JSON.parse(await powershell(script));
	}
	const { stdout } = await run("ps", ["-axww", "-o", "pid=,ppid=,args="], LIMITS);
	return stdout.split("\n").flatMap((line) => {
		const [, pid, parent, command] = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line) ?? [];
		return command === undefined ? [] : [{ pid: Number(pid), parent: Number(parent), command }];
	});
}
