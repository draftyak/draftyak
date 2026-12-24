import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { type MailEvidence, type ParsedMail, parseMail } from "@draftyak/content";
import { build } from "tsdown";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { selfContained } from "../../tsdown.hub.config.ts";

const PACKAGE = path.resolve(import.meta.dirname, "../..");
const CALLER = "compiled-worker.mjs";
const WORKER = "worker-entry.mjs";
const SHIPPED = path.join(PACKAGE, "dist", WORKER);
const DEADLINE_MS = 10_000;
const HIDDEN = "DYTEST-HIDDEN";
const evidence: MailEvidence = { provider: "generic", ownerAddresses: ["owner@example.invalid"] };
const raw = Buffer.from(
	[
		"From: Sender <sender@example.invalid>",
		"To: Owner <owner@example.invalid>",
		"Subject: DYTEST hidden text",
		"MIME-Version: 1.0",
		"Content-Type: text/html; charset=utf-8",
		"",
		"<style>.escaped { d\\69 splay: n\\6f ne } @media screen { .screen { display: none } }",
		"div > .child { opacity: 0 }</style>",
		"<p>First line</p>",
		`<p style="display:/**/none">${HIDDEN}</p>`,
		`<p class="escaped">${HIDDEN}</p>`,
		`<p class="screen">${HIDDEN}</p>`,
		`<div><b class="child">${HIDDEN}</b></div>`,
		`<p style="color:#ffffffff;background-color:#fff">${HIDDEN}</p>`,
		"<p>Last line</p>",
	].join("\r\n"),
);
// Never ends the first two jobs of its process, then hands over to the shipped file.
const HANGING = `import { parentPort, threadId } from "node:worker_threads";
if (threadId > 2) await import("./shipped.mjs");
else {
	parentPort.once("message", () => { for (;;); });
	parentPort.postMessage({ ready: true });
}`;
// Answers every job with a code that nothing else here gives.
const STRANGER = `import { parentPort } from "node:worker_threads";
parentPort.once("message", () => parentPort.postMessage({ ok: false, code: "OUTPUT_LIMIT" }));
parentPort.postMessage({ ready: true });`;

const folders: string[] = [];
/** Outside the repository, because Node looks for packages in every folder above a file. */
function folder(): string {
	const created = mkdtempSync(path.join(os.tmpdir(), "draftyak-parser-worker-"));
	folders.push(created);
	return created;
}

let bundled = "";
let elsewhere = "";
beforeAll(async () => {
	bundled = folder();
	elsewhere = folder();
	writeFileSync(path.join(elsewhere, WORKER), STRANGER);
	await build({
		...selfContained,
		config: false,
		cwd: PACKAGE,
		entry: { "compiled-worker": `test/content/fixtures/${CALLER}` },
		outDir: bundled,
		logLevel: "warn",
	});
});
afterAll(() => {
	for (const created of folders) rmSync(created, { recursive: true, force: true });
});

/** What a caller in `stage` gets for the mail at each deadline, started from another folder. */
function parseIn(stage: string, ...deadlines: readonly number[]): readonly unknown[] {
	const caller = path.join(stage, CALLER);
	copyFileSync(path.join(bundled, CALLER), caller);
	const child = spawnSync(process.execPath, [caller], {
		cwd: elsewhere,
		env: {},
		input: JSON.stringify({ raw: raw.toString("base64"), evidence, deadlines }),
		encoding: "utf8",
		timeout: 60_000,
		windowsHide: true,
	});
	expect(child.error).toBeUndefined();
	expect(child.stderr).toBe("");
	expect(child.status).toBe(0);
	return JSON.parse(child.stdout) as readonly unknown[];
}

describe("the mail parser's worker file in the hub's build", () => {
	it("cleans a mail as its source does, with no package in reach", async () => {
		// The build stops for a package that the file imports, but not for one that it requires.
		expect(readFileSync(SHIPPED, "utf8").includes("createRequire")).toBe(false);
		const stage = folder();
		copyFileSync(SHIPPED, path.join(stage, WORKER));
		const [mail] = parseIn(stage, DEADLINE_MS) as [ParsedMail];
		expect(mail).toEqual(await parseMail(raw, evidence));
		expect(mail.body.text).toMatch(/^First line\n+Last line$/);
	});

	it("ends a hanging job at its deadline and parses the next mail", () => {
		const stage = folder();
		copyFileSync(SHIPPED, path.join(stage, "shipped.mjs"));
		writeFileSync(path.join(stage, WORKER), HANGING);
		expect(parseIn(stage, 50, 50, DEADLINE_MS)).toEqual([
			"TIMEOUT",
			"TIMEOUT",
			expect.objectContaining({ subject: "DYTEST hidden text" }),
		]);
	});

	it("refuses a mail when the file is gone, and takes none from the working folder", () => {
		expect(parseIn(folder(), DEADLINE_MS)).toEqual(["WORKER_FAILED"]);
	});
});
