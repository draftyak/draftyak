import { object } from "./integrity.ts";

const lifecycle = [
	"preinstall",
	"install",
	"postinstall",
	"prepublish",
	"preprepare",
	"prepare",
	"postprepare",
];

export function noInstallScripts(row: Record<string, unknown>, name: string): void {
	if (row.scripts === undefined) return;
	const scripts = object(row.scripts);
	for (const script of lifecycle) {
		if (Object.hasOwn(scripts, script))
			throw new Error(`install lifecycle script ${script}: ${name}`);
	}
}
