import { type Target, targets } from "./runbook.ts";

export interface ThreatLedgerProblem {
	line: number;
	rule: string;
	id?: string;
}

/** One row of the evidence table: what the document claims, not what a repository confirms. */
export interface ThreatEvidence {
	id: string;
	line: number;
	threats: readonly string[];
	file: string;
	title: string;
	command: string;
	targets: readonly Target[];
	commit: string;
	result: string;
}

/** Document diagnostics only; no array contains accepted security results. */
export interface ThreatLedgerDiagnostics {
	structure: ThreatLedgerProblem[];
	unresolved: ThreatLedgerProblem[];
	evidence: ThreatEvidence[];
}

/** Answers for one checked-out commit. */
export interface EvidenceRepository {
	/** A regular file's text, or undefined when the commit has no such file. */
	text(file: string): string | undefined;
	/** Whether the given commit is the checked-out one or an ancestor of it. */
	contains(commit: string): boolean;
	/** Whether the file still has the bytes it had at the given commit. */
	unchangedSince(commit: string, file: string): boolean;
}

interface Line {
	text: string;
	number: number;
	/** A blank source line; a line masked as literal is never blank. */
	blank: boolean;
}

interface Row {
	cells: string[];
	line: number;
}

// Original headings and dispositions from the reviewed pilot obligations ledger.
const headings: readonly string[] = [
	"Injected mail steers drafting",
	"Header spoofing (Reply-To, forged Authentication-Results, plugin-asserted direction)",
	"Agent proposes an exfiltrating send",
	"Agent leaks or mutates mail",
	"Prompt output carries injected text with the user's authority",
	"Elicitation phishing or automated accept",
	"Hostile draft text runs script in an Apps view (incl. Claude mobile's native WebView)",
	"A view injects into the conversation or calls tools (`ui/message`, `ui/update-model-context`, `tools/call`)",
	"Completion leaks mailbox data",
	"Header/body smuggling on resources and prompts",
	"Malicious plugin sends or alters a send",
	"Plugin sandbox escape (JS or Python)",
	"Python plugin escapes Pyodide",
	"Tampered or substituted Python runtime or wheel (Pyodide ignores integrity hashes in Node and can fall back to its CDN)",
	"Memory exhaustion (wasm memory and ArrayBuffers escape `--max-old-space-size`)",
	"Worker escapes the permission model (`new Worker(…, {execArgv: []})` runs unpermissioned)",
	"Plugin opens the hub's inspector or signals it (`process._debugProcess` and `process.kill` are ungated)",
	"Malicious package or rug-pull update",
	"Injected mail steers lookups or exfiltrates through tool arguments",
	"Tool poisoning or rug pull",
	"Hostile or compromised tool results",
	"Tool plugin exfiltrates or beacons",
	"Tool upstream receives or trains on inbox data",
	"Calendar address theft or over-sharing",
	"Hostile HTML",
	"Compromised webview",
	"Replay, edit after approval, double send, crash",
	"Early, late or duplicate scheduled send (timer overflow, wall-clock jump, suspend, DST, hub down)",
	"Stale approval used after the world changed (approver or SMS host revoked, restore, credential loss, quarantine, read-only switch, policy change, Slack channel facts changed, new reply)",
	"Schedule manipulation by agents or inbound mail (setting or extending the time, sending early, cancelling the owner's items, editing a scheduled draft, replying to suppress a send)",
	"**Restore rollback**",
	"**Approver bootstrap abuse**",
	"Canonicalization tricks",
	"Stolen device or key",
	"Stolen OAuth token, consent phishing, push bombing",
	"SSRF; OAuth mix-up; DNS rebinding, CSRF, token in URL (CVE-2026-25253 class)",
	"Device↔hub MITM, intercepted pairing link",
	"Spoofed SMS broadcast or forged inbound text",
	"Forged, replayed, mutated or misdirected send ticket",
	"Another app or the webview tries to make the host send",
	"Hostile host attacks the hub",
	"Lost or stolen phone",
	"Lossy encoding or segment tricks",
	"OTP or code leakage to AI, MCP or tools",
	"Premium-rate or emergency destinations",
	"Public listener exposes private routes",
	"Theft of disk, backups or logs",
	"Vendor-policy breach",
	"Extension module weakens the gate",
	"Test hooks or CI supply chain",
];

const retained = new Set([1, 2, 17, 25, 26, 27, 28, 32, 33, 34, 37, 47, 49, 50]);
const trimmed = new Set([11, 12, 15, 16, 18, 29, 30, 31, 36, 48]);
// Rows whose required property names every selected operating system or its native behavior.
const everyTarget = new Set([12, 15, 16, 17, 25, 26, 27, 28, 31, 34, 47, 50]);
const threatIds = headings.map((_, index) => `T${String(index + 1).padStart(2, "0")}`);
const bindableIds = threatIds.filter(
	(_, index) => retained.has(index + 1) || trimmed.has(index + 1),
);
const invariantHeadings: readonly string[] = [
	"I1 no send without approval",
	"I2 untrusted data stays in data sinks unless flagged",
	"I3 credentials never leave the hub",
	"I4 loosening needs admin step-up, tightening does not",
	"I5 content never reaches tool inputs",
];
const unbound = "UNBOUND in this ledger; retained evidence is required.";
const deferred = "Deferred obligation; no pilot feature-test pass claimed. A01 remains current.";
const absenceBinding =
	"**Binding: UNBOUND.** The following are required observations, not completed";
const absenceOwners: readonly string[] = [
	"M2 hub/challenge/startup owners",
	"M2 plugin admission/supervisor/broker owners",
	"M4 native capability/route/statement callers",
	"M10 release-guard owner and separately assigned module owners",
	"M11.8/.15",
];
const evidenceId = /^E(?:0[1-9]|[1-9]\d{1,2})$/;
// A spike is a prototype, and only TypeScript and Rust suites cover the retained rows.
const evidenceFile =
	/^(?!spikes\/)(?:[\w@-][\w.@-]*\/)+[\w@-][\w.@-]*(?:\.(?:test|spec)\.(?:tsx?|mjs)|\.rs)$/;
const evidenceResults: readonly string[] = ["passed", "failed", "cancelled", "skipped", "unrun"];
// Where a test with one of these tags runs; on the other targets it is skipped and the run passes.
const systemTags: ReadonlyMap<string, readonly Target[]> = new Map([
	["requires:windows", ["win32-x64"]],
	["requires:linux", ["linux-x64"]],
	["requires:macos", ["darwin-arm64"]],
	["requires:posix", ["darwin-arm64", "linux-x64"]],
	["requires:ext4", ["linux-x64"]],
	["requires:temp-file-scan", ["win32-x64", "linux-x64"]],
]);
const unverified = "evidence-unverified";

function problem(line: number, rule: string, value = ""): ThreatLedgerProblem {
	const invariant = invariantHeadings.indexOf(value);
	const id =
		threatIds.includes(value) || value === "A01" || evidenceId.test(value)
			? value
			: invariant === -1
				? undefined
				: `I${invariant + 1}`;
	return id ? { line, rule, id } : { line, rule };
}

function hasUnsupportedControl(text: string): boolean {
	for (const character of text) {
		const code = character.charCodeAt(0);
		if (code <= 8 || (code >= 11 && code <= 31) || code === 127) return true;
	}
	return false;
}

/** A bounded Markdown view: fences/comments/code stay literal; raw HTML is refused. */
function visibleLines(source: string, problems: ThreatLedgerProblem[]): Line[] {
	const lines: Line[] = [];
	let fence: { marker: string; length: number } | undefined;
	let comment = false;
	let listContainer = false;
	let listContentColumn: number | undefined;
	let listLiteral: { marker: string; length: number } | undefined;
	let listLiteralInterrupted = false;
	for (const [index, text] of source
		.replaceAll("\r\n", "\n")
		.replaceAll("\r", "\n")
		.split("\n")
		.entries()) {
		const number = index + 1;
		const mask = () => lines.push({ text: "", number, blank: false });
		if (fence) {
			const close = /^ {0,3}(`+|~+)[ \t]*$/.exec(text);
			if (close?.[1]?.[0] === fence.marker && close[1].length >= fence.length) fence = undefined;
			mask();
			continue;
		}
		if (comment) {
			const end = text.indexOf("-->");
			if (end !== -1) {
				comment = false;
				if (text.slice(end + 3).trim()) problems.push({ line: number, rule: "markdown-comment" });
			}
			mask();
			continue;
		}
		if (/^[ \t]*$/.test(text)) {
			lines.push({ text: "", number, blank: true });
			continue;
		}
		const listStart = /^( {0,3})([-+*]|\d{1,9}[.)])([ \t]+|$)(.*)$/.exec(text);
		if (listStart) {
			const [, indent = "", marker = "", padding = "", content = ""] = listStart;
			const ambiguous =
				(listContainer && (indent.length > 0 || lines.at(-1)?.blank !== true)) ||
				/^(?:[-+*]|\d{1,9}[.)]|>)(?:[ \t]+|$)/.test(content);
			// Only a simple ASCII list layout may establish a literal fence's content column.
			listContentColumn =
				!ambiguous && /^ {1,4}$/.test(padding) && content
					? indent.length + marker.length + padding.length
					: undefined;
			listContainer = true;
			listLiteral = undefined;
			listLiteralInterrupted = false;
		} else if (listContainer && /^[ \t]+(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/.test(text)) {
			listContentColumn = undefined;
			listLiteral = undefined;
			listLiteralInterrupted = true;
		} else if (/^\S/.test(text)) {
			// A nonblank lazy continuation can still belong to the preceding list paragraph.
			listContainer = listContainer && lines.at(-1)?.blank !== true;
			listContentColumn = undefined;
			listLiteral = undefined;
			listLiteralInterrupted = listContainer;
		}
		if (listLiteral && !/^(?: {4}|\t)/.test(text)) {
			listLiteral = undefined;
			listLiteralInterrupted = true;
		}
		if (/^(?: {4}|\t)/.test(text)) {
			const marker = listContentColumn === undefined ? null : /^( +)(`{3,}|~{3,})(.*)$/.exec(text);
			const relativeIndent =
				marker && listContentColumn !== undefined
					? (marker[1]?.length ?? 0) - listContentColumn
					: -1;
			if (!listLiteralInterrupted && marker?.[2] && relativeIndent >= 0 && relativeIndent < 4) {
				if (listLiteral) {
					if (
						marker[2][0] === listLiteral.marker &&
						marker[2].length >= listLiteral.length &&
						!marker[3]?.trim()
					)
						listLiteral = undefined;
				} else if (!(marker[2][0] === "`" && marker[3]?.includes("`"))) {
					listLiteral = { marker: marker[2][0] ?? "", length: marker[2].length };
				}
			}
			// Container HTML can remain active after a list dedents. This subset refuses it.
			if (listContainer && !listLiteral && /<(?:[A-Za-z/!?]|$)/.test(text))
				problems.push({ line: number, rule: "markdown-container-html" });
			mask();
			continue;
		}
		// List-contained fences are outside this grammar; their tables cannot qualify.
		if (/^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+(?:`{3,}|~{3,})/.test(text)) {
			problems.push({ line: number, rule: "markdown-container-fence" });
			mask();
			continue;
		}
		// An indented opener may belong to a list item, which closes it at the item's end.
		if (/^ {1,3}(?:`{3,}|~{3,}|<!--)/.test(text)) {
			problems.push({ line: number, rule: "markdown-indented-opener" });
			mask();
			continue;
		}
		const open = /^(`{3,}|~{3,})(.*)$/.exec(text);
		if (open?.[1]) {
			if (open[1][0] === "`" && open[2]?.includes("`"))
				problems.push({ line: number, rule: "markdown-fence" });
			fence = { marker: open[1][0] ?? "", length: open[1].length };
			mask();
			continue;
		}
		if (text.startsWith("<!--")) {
			const end = text.indexOf("-->");
			comment = end === -1;
			if (end !== -1 && text.slice(end + 3).trim())
				problems.push({ line: number, rule: "markdown-comment" });
			mask();
			continue;
		}
		if (/<(?:[A-Za-z/!?]|$)/.test(text) || hasUnsupportedControl(text)) {
			problems.push({ line: number, rule: "markdown-unsupported" });
			mask();
			continue;
		}
		lines.push({ text, number, blank: false });
	}
	if (fence || comment) problems.push({ line: lines.length, rule: "markdown-unclosed" });
	return lines;
}

function section(lines: Line[], heading: string, problems: ThreatLedgerProblem[]): Line[] {
	// Indented copies are still found, but only an exact column-0 heading counts.
	const starts = lines.filter((line) => line.text.trim() === heading);
	if (starts.length !== 1 || starts[0]?.text !== heading)
		problems.push({ line: starts[0]?.number ?? 1, rule: "section" });
	const start = starts[0];
	if (!start) return [];
	const index = lines.indexOf(start) + 1;
	const end = lines.findIndex((line, offset) => offset >= index && /^ {0,3}## /.test(line.text));
	return lines.slice(index, end === -1 ? undefined : end);
}

function cells(text: string): string[] | undefined {
	if (!/^ {0,3}\|/.test(text) || !text.trimEnd().endsWith("|")) return undefined;
	// Escaped delimiters are outside this declared subset, including a terminal \|.
	if (text.includes("\\|")) return undefined;
	return text
		.trim()
		.slice(1, -1)
		.split("|")
		.map((cell) => cell.trim());
}

function table(lines: Line[], header: readonly string[], problems: ThreatLedgerProblem[]): Row[] {
	for (const line of lines) {
		if (/^ {0,3}\|/.test(line.text) && line.text.includes("\\|"))
			problems.push({ line: line.number, rule: "table-escaped-delimiter" });
	}
	const starts = lines.filter((line) => {
		const parsed = cells(line.text);
		return (
			parsed?.length === header.length && parsed.every((cell, index) => cell === header[index])
		);
	});
	// Checked tables sit at column 0, outside every list item, quote and footnote.
	if (starts.length !== 1 || !starts[0]?.text.startsWith("|"))
		problems.push({ line: starts[0]?.number ?? lines[0]?.number ?? 1, rule: "table-header" });
	const start = starts[0];
	if (!start) return [];
	const index = lines.indexOf(start);
	// Without a blank line first, the header may be a lazy list, quote or footnote line.
	if (!lines[index - 1]?.blank) problems.push({ line: start.number, rule: "table-boundary" });
	const separatorLine = lines[index + 1];
	const separator = cells(separatorLine?.text ?? "");
	if (
		!separatorLine?.text.startsWith("|") ||
		separator?.length !== header.length ||
		!separator.every((cell) => /^:?-{3,}:?$/.test(cell))
	)
		problems.push({ line: start.number + 1, rule: "table-separator" });
	const end = lines.findIndex((line, offset) => offset > index + 1 && !/^ {0,3}\|/.test(line.text));
	const rows: Row[] = [];
	for (const line of lines.slice(index + 2, end === -1 ? undefined : end)) {
		const parsed = cells(line.text);
		if (!parsed || !line.text.startsWith("|"))
			problems.push({ line: line.number, rule: "table-row" });
		if (!parsed) continue;
		if (parsed.length !== header.length) problems.push({ line: line.number, rule: "field-count" });
		if (parsed.some((cell) => !cell)) problems.push({ line: line.number, rule: "empty-field" });
		rows.push({ cells: parsed, line: line.number });
	}
	// Only a blank line or the section end may follow the last row; other text can render as a row.
	const after = end === -1 ? undefined : lines[end];
	if (after && !after.blank) problems.push({ line: after.number, rule: "table-boundary" });
	return rows;
}

function identities(
	rows: Row[],
	expected: readonly string[],
	problems: ThreatLedgerProblem[],
): void {
	if (rows.length !== expected.length)
		problems.push({ line: rows[0]?.line ?? 1, rule: "identity-count" });
	const seen = new Set<string>();
	for (const [index, row] of rows.entries()) {
		const id = row.cells[0] ?? "";
		if (seen.has(id)) problems.push(problem(row.line, "identity-duplicate", id));
		seen.add(id);
		if (id !== expected[index]) problems.push(problem(row.line, "identity-order", id));
	}
}

function inlineCode(cell: string): string {
	return /^`([^`\s](?:[^`]*[^`\s])?)`$/.exec(cell)?.[1] ?? "";
}

/** Values from `allowed`, in its order and at most once each; anything else empties the list. */
function listed<T extends string>(cell: string, allowed: readonly T[]): T[] {
	const values = cell.split(", ");
	const found = allowed.filter((value) => values.includes(value));
	return found.join(", ") === cell ? found : [];
}

function boundIds(binding: string): string[] {
	const ids = /^Bound: (.+)$/.exec(binding)?.[1]?.split(", ") ?? [];
	const ordered = ids.every(
		(id, index) =>
			evidenceId.test(id) &&
			(index === 0 || Number(id.slice(1)) > Number(ids[index - 1]?.slice(1))),
	);
	return ordered ? ids : [];
}

function readEvidence(row: Row, problems: ThreatLedgerProblem[]): ThreatEvidence {
	const [id = "", threats = "", file = "", title = "", command = ""] = row.cells;
	const [ranOn = "", commit = "", result = ""] = row.cells.slice(5);
	const evidence = {
		id,
		line: row.line,
		threats: listed(threats, bindableIds),
		file: inlineCode(file),
		title: inlineCode(title),
		command: inlineCode(command),
		targets: listed(ranOn, targets),
		commit,
		result,
	};
	const accepted: Readonly<Record<string, boolean>> = {
		"evidence-id": evidenceId.test(id),
		"evidence-threats": evidence.threats.length > 0,
		"evidence-file": evidenceFile.test(evidence.file),
		"evidence-title": evidence.title !== "",
		"evidence-command": /^(?:pnpm|node|cargo) \S/.test(evidence.command),
		"evidence-targets": evidence.targets.length > 0,
		"evidence-commit": /^[0-9a-f]{40}$/.test(commit),
		"evidence-result": evidenceResults.includes(result),
	};
	for (const [rule, valid] of Object.entries(accepted))
		if (!valid) problems.push(problem(row.line, rule, id));
	return evidence;
}

/** Every binding names existing evidence, and each evidence row names exactly its bound threats. */
function matchBindings(
	bindings: readonly { id: string; line: number; evidence: readonly string[] }[],
	evidence: readonly ThreatEvidence[],
	problems: ThreatLedgerProblem[],
): void {
	const known = new Set(evidence.map(({ id }) => id));
	for (const { id, line, evidence: named } of bindings)
		if (!named.every((name) => known.has(name)))
			problems.push(problem(line, "evidence-unknown", id));
	for (const [index, { id, line, threats }] of evidence.entries()) {
		const earlier = evidence.slice(0, index);
		if (earlier.some((other) => other.id === id))
			problems.push(problem(line, "evidence-duplicate", id));
		else if (earlier.some((other) => Number(other.id.slice(1)) > Number(id.slice(1))))
			problems.push(problem(line, "evidence-order", id));
		const users = bindings.filter((binding) => binding.evidence.includes(id));
		if (users.length === 0) problems.push(problem(line, "evidence-unused", id));
		else if (users.map((binding) => binding.id).join(", ") !== threats.join(", "))
			problems.push(problem(line, "evidence-threats-differ", id));
	}
}

/** Checks only the current document grammar. It cannot accept evidence or qualify a candidate. */
export function checkThreatLedger(source: string): ThreatLedgerDiagnostics {
	const structure: ThreatLedgerProblem[] = [];
	const unresolved: ThreatLedgerProblem[] = [];
	const lines = visibleLines(source, structure);
	const threatSection = section(
		lines,
		"## Original threat identities and pilot obligations",
		structure,
	);
	const threats = table(
		threatSection,
		[
			"ID",
			"Original threat heading",
			"Pilot disposition",
			"Item and implementation/evidence owner",
			"Required retained property or preserved later obligation",
			"Binding",
		],
		structure,
	);
	identities(threats, threatIds, structure);
	const bindings: { id: string; line: number; evidence: string[] }[] = [];
	const rowLines = new Set(threats.map((row) => row.line));
	for (const line of threatSection) {
		if (/^ {0,3}\|\s*T\d/.test(line.text) && !rowLines.has(line.number))
			structure.push({ line: line.number, rule: "threat-row-outside-table" });
	}
	for (const row of threats) {
		const [id = "", heading = "", disposition = "", , , binding = ""] = row.cells;
		const number = /^T\d{2}$/.test(id) ? Number(id.slice(1)) : 0;
		if (heading !== headings[number - 1]) structure.push(problem(row.line, "threat-heading", id));
		const expected = retained.has(number)
			? "Retained"
			: trimmed.has(number)
				? "Trimmed"
				: "Postponed";
		if (!["Retained", "Trimmed", "Postponed"].includes(disposition))
			structure.push(problem(row.line, "disposition-unsupported", id));
		else if (disposition !== expected) structure.push(problem(row.line, "disposition-changed", id));
		const isDeferred = expected === "Postponed";
		const bound = isDeferred ? [] : boundIds(binding);
		if (bound.length > 0) {
			bindings.push({ id, line: row.line, evidence: bound });
			unresolved.push(problem(row.line, unverified, id));
			continue;
		}
		if (binding !== (isDeferred ? deferred : unbound))
			structure.push(problem(row.line, "binding-unsupported", id));
		if (!isDeferred || binding !== deferred)
			unresolved.push(
				problem(row.line, binding === unbound ? "evidence-unbound" : "binding-unqualified", id),
			);
	}
	const evidenceSection = section(lines, "## Evidence bindings", structure);
	const evidence = table(
		evidenceSection,
		[
			"Evidence",
			"Threats",
			"Test file",
			"Test title",
			"Command",
			"Targets",
			"Source commit",
			"Result",
		],
		structure,
	).map((row) => readEvidence(row, structure));
	for (const { text, number } of evidenceSection) {
		if (/^ {0,3}\|\s*E\d/.test(text) && !evidence.some(({ line }) => line === number))
			structure.push({ line: number, rule: "evidence-row-outside-table" });
	}
	matchBindings(bindings, evidence, structure);

	const invariantSection = section(lines, "## Invariants and retained suite ownership", structure);
	const invariants = table(
		invariantSection,
		["Requirement", "Pilot disposition / owner", "Acceptance or gap"],
		structure,
	);
	identities(
		invariants.filter((row) => /^I\d/.test(row.cells[0] ?? "")),
		invariantHeadings,
		structure,
	);

	const absence = section(lines, "## A01 — Postponed surfaces remain absent or refused", structure);
	const bindingLines = absence.filter((line) => line.text.startsWith("**Binding:"));
	const bindingLine = bindingLines[0];
	// The binding opens its own paragraph, so no lazy list, quote or footnote line can hide it.
	const absenceIsUnbound =
		bindingLines.length === 1 &&
		bindingLine?.text === absenceBinding &&
		absence[absence.indexOf(bindingLine) - 1]?.blank === true;
	if (!absenceIsUnbound)
		structure.push({
			line: bindingLine?.number ?? absence[0]?.number ?? 1,
			rule: "absence-binding",
		});
	unresolved.push({
		line: bindingLine?.number ?? absence[0]?.number ?? 1,
		rule: absenceIsUnbound ? "evidence-unbound" : "binding-unqualified",
		id: "A01",
	});
	const owners = table(absence, ["Implementing owner", "Required current evidence"], structure);
	identities(owners, absenceOwners, structure);
	return { structure, unresolved, evidence };
}

// What may follow a title: options that leave no test out, and then the function. Any other option
// is refused unread, since `skip` has many spellings. Without a function the test is only a todo.
const tag = String.raw`(?:"[\w:./-]+"|'[\w:./-]+')`;
const option = String.raw`(?:(?:timeout|retry|repeats|concurrent)(?::[\w.* ]+)?|tags:\s*(?:${tag}|\[\s*(?:${tag},?\s*)*\]))`;
const written = String.raw`(?:async\b|function\b|\(|\w+\s*=>)`;
const byName = String.raw`(?!undefined\b|null\b)[A-Za-z_]\w*\s*(?:,\s*\d[\w.* ]*)?,?\s*\)`;
const afterTitle = String.raw`\s*,\s*(?:\{((?:\s*${option},?)*)\s*\}\s*,\s*)?(?:${written}|\w+\(\s*${written}|${byName})`;
const switchedOff = /\.(?:skip|todo|fails|only)\b/;

/** A test that a run of its file includes. */
interface FoundTest {
	/** The targets that its tags let it run on. */
	readonly targets: readonly Target[];
	/** The first lines of the blocks that it stands in, the innermost first. */
	readonly blocks: readonly string[];
}

/** The targets that no tag in this text leaves out. */
export function taggedTargets(text: string): readonly Target[] {
	const tags = text.match(/requires:[\w-]+/g) ?? [];
	return targets.filter((target) =>
		tags.every((name) => systemTags.get(name)?.includes(target) ?? true),
	);
}

// Biome's indentation shows where the blocks around a place start.
function blocksAround(source: string, index: number): string[] {
	const depthOf = (line: string): number => line.length - line.trimStart().length;
	const lines = source.slice(0, index).split("\n");
	const blocks: string[] = [];
	let depth = depthOf(lines.pop() ?? "");
	let started = true;
	for (const line of lines.toReversed()) {
		const own = depthOf(line);
		if (!line.trim() || own > depth || (own === depth && started)) continue;
		depth = own;
		// An "else" and the end of a wrapped table belong to a line above them.
		started = !/^\s*[)\]}]/.test(line);
		if (started) blocks.push(line.trim());
	}
	return blocks;
}

// Biome starts every test call on a line of its own, and a wrapped `each` table ends at that
// line's indentation. That is enough to tell a test from a comment, a suite and a longer title.
function scriptTests(source: string, title: string): FoundTest[] {
	const named = new RegExp(`\\(\\s*(["'\`])${RegExp.escape(title)}\\1${afterTitle}`, "g");
	const tests = [...source.matchAll(named)].filter(({ index }) => {
		const lines = source.slice(0, index).split("\n");
		const last = lines.pop() ?? "";
		if (/^[ \t]*(?:test|it)(?:\.(?:concurrent|sequential))*$/.test(last)) return true;
		const indent = /^[ \t]*/.exec(last)?.[0] ?? "";
		const deeper = new RegExp(`^${indent}[ \\t]`);
		const opener = /^[ \t]*[)\]}]/.test(last)
			? lines.findLast((line) => line.trim() && !deeper.test(line))
			: last;
		return (
			last.endsWith(")") &&
			opener?.startsWith(indent) &&
			!switchedOff.test(`${opener}\n${last}`) &&
			/^(?:test|it)(?:\.(?:concurrent|sequential))*\.(?:each|for|runIf|skipIf)\b/.test(
				opener.slice(indent.length),
			)
		);
	});
	return tests.map(({ 2: options = "", index }) => ({
		targets: taggedTargets(options),
		blocks: blocksAround(source, index),
	}));
}

function rustTests(source: string, title: string, command: string): FoundTest[] {
	const named = new RegExp(
		`((?:^[ \\t]*(?:#\\[|//)[^\\n]*\\n)+)[ \\t]*(?:pub )?(?:async )?fn ${RegExp.escape(title)}\\(`,
		"gm",
	);
	// Cargo leaves out the ignored tests, or with `--ignored` all others, and passes nevertheless.
	// It refuses the two flags together.
	const flags = / -- (.*)$/.exec(command)?.[1]?.split(/[\s"']+/) ?? [];
	const onlyIgnored = flags.includes("--ignored");
	const covers = (ignored: boolean): boolean =>
		!command.startsWith("cargo ") ||
		(flags.includes("--include-ignored") ? !onlyIgnored : ignored === onlyIgnored);
	return [...source.matchAll(named)]
		.filter(
			([, attributes = ""]) =>
				/^[ \t]*#\[(?:\w+::)*test\b/m.test(attributes) &&
				covers(/^[ \t]*#\[ignore\b/m.test(attributes)),
		)
		.map(() => ({ targets, blocks: [] }));
}

/** Each test with this written title that a run of its file includes, so none that is switched off. */
export function findTests(
	text: string,
	{ file, title, command }: Pick<ThreatEvidence, "file" | "title" | "command">,
): FoundTest[] {
	// Only at the start of a line: glob strings hold the same characters.
	const source = text.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, "");
	return file.endsWith(".rs") ? rustTests(source, title, command) : scriptTests(source, title);
}

/** The evidence rules that a row breaks in this repository. */
function brokenRules(evidence: ThreatEvidence, repository: EvidenceRepository): string[] {
	const { file, commit, result } = evidence;
	const rules = result === "passed" ? [] : ["evidence-not-passed"];
	const text = repository.text(file);
	if (text === undefined) return [...rules, "evidence-file-missing"];
	const [test, ...others] = findTests(text, evidence);
	if (!test) rules.push("evidence-test-missing");
	else if (others.length > 0) rules.push("evidence-test-repeated");
	else if (!evidence.targets.every((target) => test.targets.includes(target)))
		rules.push("evidence-target-skipped");
	if (!repository.contains(commit)) rules.push("evidence-commit-unknown");
	else if (!repository.unchangedSince(commit, file)) rules.push("evidence-stale");
	return rules;
}

/**
 * Holds the bound evidence against a repository and returns what stays open. A row closes only when
 * all of its evidence holds. A01 has no evidence grammar, so it stays open here.
 */
export function resolveThreatEvidence(
	{ structure, unresolved, evidence }: ThreatLedgerDiagnostics,
	repository: EvidenceRepository,
): ThreatLedgerProblem[] {
	// An unsound document supplies no evidence, and nothing in it is looked up.
	if (structure.length > 0) return unresolved;
	const checked = evidence.map((row) => ({ row, rules: brokenRules(row, repository) }));
	const open = unresolved.flatMap((entry) => {
		const { id = "", line, rule } = entry;
		if (rule !== unverified) return [entry];
		const bound = checked.filter(({ row }) => row.threats.includes(id));
		if (bound.length === 0 || bound.some(({ rules }) => rules.length > 0))
			return [problem(line, "evidence-refused", id)];
		if (!everyTarget.has(Number(id.slice(1)))) return [];
		// Separate tests may cover the targets, since a native store's test runs on one system only.
		return targets
			.filter((target) => !bound.some(({ row }) => row.targets.includes(target)))
			.map((target) => problem(line, `evidence-missing-${target}`, id));
	});
	return [
		...open,
		...checked.flatMap(({ row, rules }) => rules.map((rule) => problem(row.line, rule, row.id))),
	];
}
