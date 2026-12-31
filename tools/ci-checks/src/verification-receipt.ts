import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { planHeavyShards } from "./heavy-shards.ts";
import { appendSummary, git, runCli, setOutputs, UsageError } from "./lib.ts";
import { nativeTransportSelection } from "./native-transport.ts";

// reserved, reserved-windows and reserved-heavy: the opted-in reserved suites and their execution
// proof, in logs of their own, the second wherever windows runs and the third on ready runs.
export const jobNames = [
	"changes",
	"cheap",
	"full",
	"spikes",
	"heavy",
	"windows",
	"windows-tests",
	"windows-gate-tests",
	"windows-hub-tests",
	"windows-hub-mail-tests",
	"macos",
	"reserved",
	"reserved-windows",
	"reserved-heavy",
] as const;
type JobName = (typeof jobNames)[number];
const reservedJobs: ReadonlySet<string> = new Set([
	"reserved",
	"reserved-windows",
	"reserved-heavy",
]);
// The one line a receipt records when a reserved job failed or was cancelled on a change that
// reaches no reserved path or control.
export const RESERVED_ADVISORY =
	"reserved suites failed on a change outside reserved paths and controls; this doesn't block the PR; send the run id to the reserved files' maintainer";
type JobResult = "success" | "failure" | "cancelled" | "skipped";
type Event = "pull_request" | "push" | "workflow_dispatch";

export interface Source {
	readonly checkoutSha: string;
	readonly treeSha: string;
	readonly lockfileSha256: string;
	readonly nodeVersion: string;
	readonly platform: string;
	readonly architecture: string;
}

export interface ReceiptInput {
	readonly repository: string;
	readonly event: string;
	readonly ref: string;
	readonly eventSha: string;
	readonly headSha: string;
	readonly baseSha: string | null;
	readonly draft: boolean;
	readonly runId: string;
	readonly runAttempt: string;
	readonly nodeVersion: string;
	readonly needs: string;
}

export interface Selection {
	readonly areas: readonly string[];
	readonly rust: readonly string[];
	readonly spikes: readonly string[];
	readonly heavy: readonly string[];
	readonly templateSmoke: boolean;
	readonly nativeTransport: boolean;
	readonly ordinaryHeavy: readonly string[];
	readonly reservedRequired: boolean;
	readonly gateTests: boolean;
}

export interface Receipt {
	readonly version: 1;
	readonly run: {
		readonly url: string;
		readonly id: string;
		readonly attempt: string;
		readonly event: Event;
	};
	readonly source: {
		readonly headSha: string;
		readonly baseSha: string | null;
		readonly testedSha: string;
	};
	readonly coverage:
		| "docs"
		| "draft"
		| "linux"
		| "linux-and-windows"
		| "desktop-three-platforms"
		| "native-three-platforms";
	readonly selection: Selection | null;
	readonly jobResults: Readonly<
		Record<
			JobName,
			{
				readonly result: JobResult;
				readonly required: boolean;
				readonly source: Source | null;
				readonly nativeRequired: boolean;
				readonly nativeTransport: "passed" | null;
				readonly desktopRequired: boolean;
				readonly desktopApp: JobResult | null;
			}
		>
	>;
	readonly passed: boolean;
	readonly problems: readonly string[];
	readonly advisories: readonly string[];
}

function object(value: unknown): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new UsageError("expected an object in CI metadata");
	}
	return value as Record<string, unknown>;
}

function text(value: unknown, pattern: RegExp, name: string): string {
	if (typeof value !== "string" || pattern.exec(value)?.[0] !== value) {
		throw new UsageError(`invalid ${name} in CI metadata`);
	}
	return value;
}

const sha = (value: unknown): string => text(value, /^[a-f0-9]{40}$/, "commit or tree SHA");
const outcome = (value: unknown, name: string): JobResult =>
	text(value, /^(success|failure|cancelled|skipped)$/, name) as JobResult;

function parseJson(value: string, name: string): unknown {
	try {
		return JSON.parse(value);
	} catch {
		throw new UsageError(`invalid ${name} JSON`);
	}
}

function parseSource(value: unknown): Source | null {
	if (value === undefined || value === "") return null;
	if (typeof value !== "string" || value.length > 1024) {
		throw new UsageError("invalid source metadata size");
	}
	const source = object(parseJson(value, "source"));
	return {
		checkoutSha: sha(source.checkoutSha),
		treeSha: sha(source.treeSha),
		lockfileSha256: text(source.lockfileSha256, /^[a-f0-9]{64}$/, "lockfile hash"),
		nodeVersion: text(source.nodeVersion, /^\d+\.\d+\.\d+$/, "Node version"),
		platform: text(source.platform, /^(linux|win32|darwin)$/, "runner platform"),
		architecture: text(source.architecture, /^(x64|arm64)$/, "runner architecture"),
	};
}

// Record bounded repository paths, rather than a copy of the classifier's current vocabulary.
// The closing brace also ends a segment inside a dependent-package filter.
const segment = "(?!\\.{1,2}(?:/|\\}|$))[a-z0-9._-]+";
const repositoryPath = `${segment}(?:/${segment})*`;
const pathPattern = new RegExp(`^${repositoryPath}$`);
const heavyFilter = `(?:\\./${repositoryPath}|\\.\\.\\.\\{\\./${repositoryPath}\\})`;
const heavyPattern = new RegExp(`^${heavyFilter}$`);
const areaPattern = new RegExp(
	`^(?:${repositoryPath}|[a-z0-9][a-z0-9_-]*:(?:${repositoryPath}|${heavyFilter}))$`,
);

function selectionList(value: unknown, name: string, pattern: RegExp): readonly string[] {
	// Empty job outputs may be absent from GitHub's needs object.
	if (value === undefined || value === "") return [];
	if (typeof value !== "string" || value.length > 16 * 1024) {
		throw new UsageError(`invalid ${name} selection size`);
	}
	return selectionItems(value.split(/\r?\n/), name, pattern, 100, 200);
}

function selectionItems(
	value: unknown,
	name: string,
	pattern: RegExp,
	maximumItems: number,
	maximumLength: number,
): readonly string[] {
	if (!Array.isArray(value) || value.length > maximumItems) {
		throw new UsageError(`invalid ${name} selection count`);
	}
	const items = value.map((entry: unknown) => {
		if (
			typeof entry !== "string" ||
			entry.length > maximumLength ||
			pattern.exec(entry)?.[0] !== entry
		) {
			throw new UsageError(`invalid ${name} selection item`);
		}
		return entry;
	});
	if (new Set(items).size !== items.length) {
		throw new UsageError(`duplicate ${name} selection item`);
	}
	return items;
}

function parseSelection(outputs: Record<string, unknown>): Selection {
	if (typeof outputs.areas !== "string" || outputs.areas.length > 32 * 1024) {
		throw new UsageError("invalid areas selection size");
	}
	const areas = selectionItems(
		parseJson(outputs.areas, "areas selection"),
		"areas",
		areaPattern,
		300,
		240,
	);
	const rust = selectionList(outputs.rust, "rust", pathPattern);
	const heavy = selectionList(outputs.heavy, "heavy", heavyPattern);
	const ordinaryHeavy = selectionList(outputs["ordinary-heavy"], "ordinary-heavy", heavyPattern);
	const native = nativeTransportSelection(heavy.join("\n"), rust.join("\n"));
	const nativeTransport =
		text(outputs["native-transport"], /^(true|false)$/, "native-transport output") === "true";
	if (native.selected !== nativeTransport || native.ordinaryHeavy !== ordinaryHeavy.join("\n"))
		throw new UsageError("native transport and ordinary-heavy selections disagree");
	const spikes = selectionList(outputs.spikes, "spikes", pathPattern);
	const plan = planHeavyShards(spikes.join("\n"));
	if (
		outputs["spike-count"] !== String(plan.count) ||
		typeof outputs["spike-matrix"] !== "string" ||
		outputs["spike-matrix"].length > 32 * 1024 ||
		!isDeepStrictEqual(parseJson(outputs["spike-matrix"], "spike matrix"), plan.matrix)
	) {
		throw new UsageError("spike matrix does not preserve the selected suites");
	}
	return {
		areas,
		rust,
		spikes,
		heavy,
		ordinaryHeavy,
		nativeTransport,
		templateSmoke:
			text(outputs["template-smoke"], /^(true|false)$/, "template-smoke output") === "true",
		reservedRequired:
			text(outputs["reserved-required"], /^(true|false)$/, "reserved-required output") === "true",
		gateTests: text(outputs["gate-tests"], /^(true|false)$/, "gate-tests output") === "true",
	};
}

// Only allowlisted, content-free metadata reaches the artifact or Markdown summary.
export function buildReceipt(input: ReceiptInput): Receipt {
	const repository = text(input.repository, /^[\w.-]+\/[\w.-]+$/, "repository");
	const event = text(input.event, /^(pull_request|push|workflow_dispatch)$/, "event") as Event;
	const testedSha = sha(input.eventSha);
	const headSha = sha(input.headSha);
	const baseSha = input.baseSha === null ? null : sha(input.baseSha);
	if (event === "pull_request" && baseSha === null) {
		throw new UsageError("a PR receipt needs its base SHA");
	}
	const id = text(input.runId, /^[1-9]\d*$/, "run id");
	const attempt = text(input.runAttempt, /^[1-9]\d*$/, "run attempt");
	const nodeVersion = text(input.nodeVersion, /^\d+\.\d+\.\d+$/, "Node pin");
	if (input.needs.length > 64 * 1024) throw new UsageError("CI job metadata exceeds 64 KiB");
	const needs = object(parseJson(input.needs, "job metadata"));
	if (Object.keys(needs).some((name) => !jobNames.some((job) => job === name))) {
		throw new UsageError("unknown job in CI metadata");
	}
	const changes = object(needs.changes);
	const changesOutputs = object(changes.outputs ?? {});
	const docsOnly = changesOutputs["docs-only"] === "true";
	if (
		changes.result === "success" &&
		!["true", "false"].includes(String(changesOutputs["docs-only"]))
	) {
		throw new UsageError("successful changes job needs its docs-only output");
	}
	const selection = changes.result === "success" ? parseSelection(changesOutputs) : null;
	const full = !docsOnly && (event !== "pull_request" || !input.draft);
	const native = full && selection?.nativeTransport === true;
	const desktop = full && selection?.areas.includes("rust:crates") === true;
	const windows =
		native ||
		(!docsOnly && (input.ref === "refs/heads/main" || (event === "pull_request" && !input.draft)));
	// The reserved jobs must pass outside pull requests, and for a pull request whose change reaches
	// a reserved path or control or whose selection is unknown. Otherwise their failure is advisory.
	const reservedRequired = event !== "pull_request" || (selection?.reservedRequired ?? true);
	const required: Record<JobName, boolean> = {
		changes: true,
		cheap: true,
		full,
		spikes: full && (selection?.spikes.length ?? 0) > 0,
		heavy: full && (selection?.ordinaryHeavy.length ?? 0) > 0,
		windows: windows || desktop,
		"windows-tests": windows,
		"windows-gate-tests": windows && (selection?.gateTests ?? true),
		"windows-hub-mail-tests": windows,
		"windows-hub-tests": windows,
		macos: native || desktop,
		reserved: !docsOnly && reservedRequired,
		"reserved-windows": windows && reservedRequired,
		"reserved-heavy": full && reservedRequired,
	};
	const problems: string[] = [];
	let advisory = false;
	const entries = jobNames.map((name) => {
		const job = object(needs[name]);
		const result = outcome(job.result, "job result");
		const outputs = object(job.outputs ?? {});
		const source = parseSource(outputs.source);
		if (name === "spikes" || name === "heavy") {
			const expected =
				name === "spikes"
					? planHeavyShards(selection?.spikes.join("\n") ?? "").shards
					: (selection?.ordinaryHeavy ?? []);
			if (required[name]) {
				if (
					typeof outputs.completed !== "string" ||
					outputs.completed.length > 32 * 1024 ||
					!isDeepStrictEqual(parseJson(outputs.completed, `${name} completion`), expected)
				) {
					problems.push(`${name}: missing or mismatched selected-suite completion`);
				}
			} else if (
				result !== "skipped" ||
				(outputs.completed !== undefined && outputs.completed !== "")
			) {
				problems.push(`${name}: unexpected execution or completion without selected suites`);
			}
		}
		const nativeJob = name === "full" || name === "windows" || name === "macos";
		const nativeRequired = native && nativeJob;
		const completion = nativeJob ? outputs["native-transport"] : undefined;
		const nativeTransport =
			completion === undefined || completion === ""
				? null
				: (text(completion, /^passed$/, "native transport completion") as "passed");
		if (nativeRequired && nativeTransport !== "passed")
			problems.push(`${name}: missing native transport completion`);
		if (!nativeRequired && nativeTransport !== null)
			problems.push(`${name}: unexpected native transport completion`);
		// GitHub's own outcome of the step: a job stays successful when its step is skipped.
		const desktopRequired = desktop && nativeJob;
		const step = nativeJob ? outputs["desktop-app"] : undefined;
		const desktopApp =
			step === undefined || step === "" ? null : outcome(step, "desktop app outcome");
		if (desktopRequired && desktopApp !== "success")
			problems.push(`${name}: missing desktop app completion`);
		if (!desktopRequired && desktopApp === "success")
			problems.push(`${name}: unexpected desktop app completion`);
		const failed = result === "failure" || result === "cancelled";
		if (failed && !reservedRequired && reservedJobs.has(name)) advisory = true;
		else if ((required[name] && result !== "success") || failed) {
			problems.push(`${name}: ${result}`);
		}
		if (result === "success" && source === null) problems.push(`${name}: missing source metadata`);
		if (source !== null) {
			if (source.checkoutSha !== testedSha)
				problems.push(`${name}: checkout differs from tested SHA`);
			if (source.nodeVersion !== nodeVersion) problems.push(`${name}: Node differs from the pin`);
			const platform =
				name === "macos"
					? "darwin"
					: name === "windows" ||
							name === "windows-tests" ||
							name === "windows-gate-tests" ||
							name === "windows-hub-tests" ||
							name === "windows-hub-mail-tests" ||
							name === "reserved-windows"
						? "win32"
						: "linux";
			if (source.platform !== platform) problems.push(`${name}: unexpected runner platform`);
			const architecture = name === "macos" ? "arm64" : "x64";
			if (source.architecture !== architecture)
				problems.push(`${name}: unexpected runner architecture`);
		}
		return [
			name,
			{
				result,
				required: required[name],
				source,
				nativeRequired,
				nativeTransport,
				desktopRequired,
				desktopApp,
			},
		] as const;
	});
	const jobResults = Object.fromEntries(entries) as Receipt["jobResults"];
	const reference = jobResults.changes.source;
	for (const [name, job] of entries) {
		if (job.source === null || reference === null) continue;
		if (job.source.treeSha !== reference.treeSha)
			problems.push(`${name}: tree differs between jobs`);
		if (job.source.lockfileSha256 !== reference.lockfileSha256)
			problems.push(`${name}: lockfile differs between jobs`);
	}
	return {
		version: 1,
		run: {
			url: `https://github.com/${repository}/actions/runs/${id}/attempts/${attempt}`,
			id,
			attempt,
			event,
		},
		source: { headSha, baseSha, testedSha },
		coverage: native
			? "native-three-platforms"
			: desktop
				? "desktop-three-platforms"
				: docsOnly
					? "docs"
					: !full
						? "draft"
						: windows
							? "linux-and-windows"
							: "linux",
		selection,
		jobResults,
		passed: problems.length === 0,
		problems,
		advisories: advisory ? [RESERVED_ADVISORY] : [],
	};
}

export function renderSummary(receipt: Receipt): string {
	const selection = receipt.selection;
	const selected = (values: readonly string[]): string =>
		values.length === 0 ? "none" : values.map((value) => `\`${value}\``).join(", ");
	const completions = (
		title: string,
		required: "nativeRequired" | "desktopRequired",
		completion: "nativeTransport" | "desktopApp",
	): string[] => [
		`| ${title} | Required | Completion | Actual runner |`,
		"| --- | --- | --- | --- |",
		...(["full", "windows", "macos"] as const).map((name) => {
			const job = receipt.jobResults[name];
			const absentRunner = job.result === "skipped" ? "not run" : "not reported";
			const runner =
				job.source === null ? absentRunner : `${job.source.platform}/${job.source.architecture}`;
			const absentCompletion =
				job[required] && job.result !== "skipped" ? "not reported" : "not executed";
			return `| ${name} | ${job[required] ? "yes" : "no"} | ${job[completion] ?? absentCompletion} | ${runner} |`;
		}),
		"",
	];
	return [
		`### CI verification: ${receipt.passed ? "passed" : "failed"} (${receipt.coverage})`,
		"",
		`- PR/source head: \`${receipt.source.headSha}\``,
		`- Base: \`${receipt.source.baseSha ?? "not applicable"}\``,
		`- Tested checkout: \`${receipt.source.testedSha}\` (PR merge commit on pull requests)`,
		`- [Run ${receipt.run.id}, attempt ${receipt.run.attempt}](${receipt.run.url})`,
		"",
		"| Job | Result | Required for this run |",
		"| --- | --- | --- |",
		...jobNames.map(
			(name) =>
				`| ${name} | ${receipt.jobResults[name].result} | ${receipt.jobResults[name].required ? "yes" : "no"} |`,
		),
		"",
		...completions("Native transport", "nativeRequired", "nativeTransport"),
		...completions("Desktop app", "desktopRequired", "desktopApp"),
		...(selection === null
			? ["Selection unavailable: changes job did not succeed."]
			: [
					"| Selection | Value |",
					"| --- | --- |",
					`| Areas | ${selected(selection.areas)} |`,
					`| Rust workspaces | ${selected(selection.rust)} |`,
					`| Spike suites | ${selected(selection.spikes)} |`,
					`| Heavy filters | ${selected(selection.heavy)} |`,
					`| Ordinary heavy filters | ${selected(selection.ordinaryHeavy)} |`,
					`| Native transport selected | ${selection.nativeTransport ? "yes" : "no"} |`,
					`| Template-smoke output | ${selection.templateSmoke ? "yes" : "no"} |`,
					`| Reserved suites required | ${selection.reservedRequired ? "yes" : "no"} |`,
					`| Gate's slow tests selected | ${selection.gateTests ? "yes" : "no"} |`,
				]),
		"",
		"Selection is classifier output, not proof of execution. Compare GitHub's job and step conclusions with the item's acceptance commands and run checks CI did not select.",
		"GitHub job records are authoritative; this receipt cannot establish its own trustworthiness.",
		"",
		"This receipt covers these CI jobs. A successful job does not establish that every test ran. Other workflows, live/device checks and owner acceptance remain separate.",
		...receipt.problems.map((problem) => `- ${problem}`),
		...receipt.advisories.flatMap((line) => ["", line]),
	].join("\n");
}

function sourceAt(root: string): Source {
	return {
		checkoutSha: sha(git(["rev-parse", "HEAD"], root).trim()),
		treeSha: sha(git(["rev-parse", "HEAD^{tree}"], root).trim()),
		lockfileSha256: createHash("sha256")
			.update(readFileSync(path.join(root, "pnpm-lock.yaml")))
			.digest("hex"),
		nodeVersion: process.versions.node,
		platform: process.platform,
		architecture: process.arch,
	};
}

function main(argv: readonly string[]): number {
	const root = process.cwd();
	if (argv.length === 1 && argv[0] === "capture") {
		const source = sourceAt(root);
		if (source.checkoutSha !== process.env.GITHUB_SHA)
			throw new UsageError("checkout differs from event SHA");
		setOutputs({ source: JSON.stringify(source) });
		console.log(`CI source: ${source.checkoutSha}, Node ${source.nodeVersion}, ${source.platform}`);
		return 0;
	}
	if (argv.length !== 1 || argv[0] !== "report") throw new UsageError("expected capture or report");
	const env = process.env;
	const base = env.CI_BASE_SHA;
	const draft = text(env.CI_PR_DRAFT, /^(true|false)$/, "draft state") === "true";
	const receipt = buildReceipt({
		repository: env.GITHUB_REPOSITORY ?? "",
		event: env.GITHUB_EVENT_NAME ?? "",
		ref: env.GITHUB_REF ?? "",
		eventSha: env.GITHUB_SHA ?? "",
		headSha: env.CI_HEAD_SHA ?? "",
		baseSha: !base || /^0+$/.test(base) ? null : base,
		draft,
		runId: env.GITHUB_RUN_ID ?? "",
		runAttempt: env.GITHUB_RUN_ATTEMPT ?? "",
		nodeVersion: readFileSync(path.join(root, ".node-version"), "utf8").trim(),
		needs: env.CI_NEEDS ?? "",
	});
	if (!env.RUNNER_TEMP) throw new UsageError("RUNNER_TEMP is required");
	writeFileSync(
		path.join(env.RUNNER_TEMP, "ci-verification.json"),
		`${JSON.stringify(receipt, null, 2)}\n`,
		{ flag: "wx" },
	);
	appendSummary(renderSummary(receipt));
	console.log(
		`CI verification: ${receipt.passed ? "passed" : "failed"} (${receipt.coverage}); ${receipt.run.url}`,
	);
	for (const line of receipt.advisories) console.log(line);
	return receipt.passed ? 0 : 1;
}

if (typeof import.meta.main !== "boolean") {
	console.error("nothing ran: this Node can't say if it started this file (see .node-version)");
	process.exit(1);
}
if (import.meta.main) await runCli("verification-receipt", () => main(process.argv.slice(2)));
