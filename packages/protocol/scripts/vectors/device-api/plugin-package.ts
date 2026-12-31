import { jcsSha256, sha256Hex } from "../../../src/hash.ts";
import { canonicalize } from "../../../src/jcs.ts";
import type { VectorFile } from "../../vectors.ts";
import { community } from "../manifests/core.ts";
import { SNAPSHOT_IDS } from "../snapshot.ts";
import { adminFixture, adminSubject, without } from "./admin.ts";
import type { ApiCase } from "./cases.ts";

type ObjectValue = Record<string, unknown>;
const route = "plugin-package";
export const packagedManifest: ObjectValue = { ...community };
export const packagedInventory: ObjectValue = {
	name: community.id,
	version: community.version,
	integrity: `sha512-${"DYTEST".repeat(14)}Aw==`,
	entry: "dist/index.mjs",
	files: [
		{ path: "dist/index.mjs", bytes: 1200, sha256: "1".repeat(64) },
		{ path: "draftyak.plugin.json", bytes: 900, sha256: "2".repeat(64) },
		{ path: "package.json", bytes: 300, sha256: "3".repeat(64) },
	],
};
const encoded = (document: string | Buffer): string => Buffer.from(document).toString("base64url");

interface Documents {
	readonly manifest: string | Buffer;
	readonly inventory: string | Buffer;
}
const documents: Documents = {
	manifest: canonicalize(packagedManifest),
	inventory: canonicalize(packagedInventory),
};
const answerWith = ({ manifest, inventory }: Documents = documents): ObjectValue => ({
	id: SNAPSHOT_IDS.op,
	manifest: encoded(manifest),
	inventory: encoded(inventory),
});
/** The review of an operation whose hashes fit `packaged`, with `to` and the subject changed. */
export function packageReview(
	packaged: Documents = documents,
	to: ObjectValue = {},
	subject: ObjectValue = {},
	kind = "plugin.install",
): ObjectValue {
	const base = adminSubject(kind === "plugin.install" ? "plugin-install" : "plugin-upgrade");
	return adminFixture(kind, {
		...base,
		pluginId: community.id,
		...subject,
		to: {
			...(base.to as ObjectValue),
			version: community.version,
			inventoryDigest: sha256Hex(packaged.inventory),
			manifestDigest: sha256Hex(packaged.manifest),
			egressDigest: jcsSha256(community.egress),
			sendDigest: jcsSha256(community.send),
			...to,
		},
	}).review as ObjectValue;
}
export const packageValues: Readonly<Record<string, unknown>> = {
	PluginPackage: answerWith(),
	PluginInventory: packagedInventory,
};

export function packageCases(): ApiCase[] {
	const cases: ApiCase[] = [];
	const add = (name: string, action: string, fields: ObjectValue, valid = false): void => {
		cases.push({ id: `plugin-${name}`, action, ...fields, valid });
	};

	const sent = (label: string, value: unknown, valid = false): void =>
		add(`package-${label}`, "response", { route, value }, valid);
	const answer = answerWith();
	for (const member of Object.keys(answer)) sent(`without-${member}`, without(answer, member));
	for (const [member, extra] of [
		["surface", encoded("{}")],
		["kind", "plugin.install"],
		["path", "C:/DYTEST"],
		["pin", "123456"],
	] as const)
		sent(`with-${member}`, { ...answer, [member]: extra });
	sent("lower-case-id", { ...answer, id: SNAPSHOT_IDS.op.toLowerCase() });
	for (const member of ["manifest", "inventory"] as const)
		for (const [label, changed] of [
			["empty", ""],
			["null", null],
			["as-object", {}],
			["as-list", [answer[member]]],
			["as-json", canonicalize(packagedManifest)],
			["padded", `${encoded("{} ")}====`],
			["of-one-character", "e"],
			["with-unused-bits", "e31"],
			["with-a-line-break", "e30\n"],
			["of-the-other-alphabet", "+/+/"],
		] as const)
			sent(`${member}-${label}`, { ...answer, [member]: changed });
	// The form alone says nothing about what the documents hold.
	sent("with-other-documents", { ...answer, manifest: "e30", inventory: "e30" }, true);

	const listed = (label: string, change: ObjectValue, valid = false): void =>
		add(
			`inventory-${label}`,
			"schema",
			{ schema: "PluginInventory", value: { ...packagedInventory, ...change } },
			valid,
		);
	for (const member of Object.keys(packagedInventory))
		add(`inventory-without-${member}`, "schema", {
			schema: "PluginInventory",
			value: without(packagedInventory, member),
		});
	listed("with-directory", { directory: "C:/DYTEST" });
	for (const [label, name, valid] of [
		["without-scope", "channel-gmail", true],
		["longest", `@example/${"a".repeat(205)}`, true],
		["too-long", `@example/${"a".repeat(206)}`, false],
		["empty", "", false],
		["upper-case", "@example/Chat", false],
		["empty-scope", "@/chat", false],
		["empty-after-scope", "@example/", false],
		["two-slashes", "@example/chat/more", false],
		["slash-without-scope", "example/chat", false],
		["starting-with-dot", "@example/.chat", false],
		["with-a-space", "@example/ch at", false],
		["with-another-script", "@example/ch\u0430t", false],
	] as const)
		listed(`name-${label}`, { name }, valid);
	for (const [label, version, valid] of [
		["with-prerelease", "1.2.3-beta.1+build-7", true],
		["longest", "1".repeat(128), true],
		["too-long", "1".repeat(129), false],
		["empty", "", false],
		["with-a-space", "1.2.3 ", false],
		["with-a-line-break", "1.2.3\n", false],
		["as-number", 1.2, false],
	] as const)
		listed(`version-${label}`, { version }, valid);
	const digest = "DYTEST".repeat(14);
	for (const [label, integrity, valid] of [
		["of-the-other-signs", `sha512-${"+/".repeat(42)}+Q==`, true],
		["with-unused-bits", `sha512-${digest}AB==`, false],
		["without-padding", `sha512-${digest}Aw`, false],
		["too-short", `sha512-${digest.slice(4)}Aw==`, false],
		["too-long", `sha512-${digest}DYTEAw==`, false],
		["of-another-hash", `sha256-${digest}Aw==`, false],
		["url-alphabet", `sha512-${"-_".repeat(42)}Aw==`, false],
		["with-a-second-hash", `sha512-${digest}Aw== sha512-${digest}Aw==`, false],
	] as const)
		listed(`integrity-${label}`, { integrity }, valid);
	listed("entry-that-is-no-file", { entry: "dist/other.mjs" });
	const fileWith = (path: unknown): ObjectValue => ({ path, bytes: 1, sha256: "1".repeat(64) });
	for (const [label, path, valid] of [
		["in-a-folder", "a/b/@c/d+e_f-g.mjs", true],
		["longest", "a".repeat(200), true],
		["too-long", "a".repeat(201), false],
		["empty", "", false],
		["absolute", "/index.mjs", false],
		["of-a-drive", "C:/index.mjs", false],
		["leading-up", "../index.mjs", false],
		["with-an-empty-folder", "dist//index.mjs", false],
		["hidden", "dist/.index.mjs", false],
		["of-a-folder", "dist/", false],
		["with-backslash", "dist\\index.mjs", false],
		["with-a-space", "dist/in dex.mjs", false],
		["with-a-line-break", "index.mjs\n", false],
		["with-another-script", "ind\u0435x.mjs", false],
		["as-number", 1, false],
	] as const)
		listed(`path-${label}`, { entry: path, files: [fileWith(path)] }, valid);
	const [first, second, third] = packagedInventory.files as [ObjectValue, ObjectValue, ObjectValue];
	listed("with-no-file", { files: [] });
	listed("with-one-file", { files: [first] }, true);
	listed("files-in-another-order", { files: [second, first, third] });
	listed("file-twice", { files: [first, first, second] });
	listed("files-as-object", { files: { "0": first } });
	for (const [label, change, valid] of [
		["empty", { bytes: 0 }, true],
		["largest", { bytes: 16_777_216 }, true],
		["too-large", { bytes: 16_777_217 }, false],
		["of-negative-length", { bytes: -1 }, false],
		["of-half-a-byte", { bytes: 1.5 }, false],
		["length-as-text", { bytes: "1200" }, false],
		["upper-case-hash", { sha256: "A".repeat(64) }, false],
		["short-hash", { sha256: "1".repeat(63) }, false],
		["with-mode", { mode: 420 }, false],
	] as const)
		listed(`file-${label}`, { files: [{ ...first, ...change }, second, third] }, valid);
	listed("file-without-hash", { files: [without(first, "sha256"), second, third] });

	// Only the documents that the review's hashes stand for, about the plugin that it names.
	const check = (label: string, value: unknown, review: unknown, valid = false): void =>
		add(`package-for-${label}`, "plugin-package", { answer: value, review }, valid);
	const review = packageReview();
	check("an-install", answer, review, true);
	check("an-upgrade", answer, packageReview(documents, {}, {}, "plugin.upgrade"), true);
	const from = { versionId: SNAPSHOT_IDS.candidate, version: community.version };
	check(
		"a-way-back",
		answer,
		packageReview(
			documents,
			{ registryGeneration: 5 },
			{ intent: "re-enable", from: { ...from, registryGeneration: 4, state: "disabled" } },
		),
		true,
	);
	check("another-operation", { ...answer, id: SNAPSHOT_IDS.login }, review);
	check("a-review-of-another-operation", answer, { ...review, id: SNAPSHOT_IDS.login });
	check("a-review-with-another-digest", answer, { ...review, digest: "f".repeat(64) });
	check("another-kind-of-review", answer, adminFixture("data.backup").review);
	check("an-answer-with-more", { ...answer, surface: "e30" }, review);
	check("no-answer", null, review);
	check("no-review", answer, null);
	check(
		"null-as-the-hash-of-a-way-to-send",
		answer,
		packageReview(documents, { sendDigest: null }),
	);
	check(
		"documents-in-the-wrong-place",
		{ ...answer, manifest: answer.inventory, inventory: answer.manifest },
		review,
	);
	check(
		"another-manifest",
		answerWith({ ...documents, manifest: canonicalize({ ...packagedManifest, license: "MIT" }) }),
		review,
	);
	check(
		"another-inventory",
		answerWith({
			...documents,
			inventory: canonicalize({ ...packagedInventory, files: [first, second] }),
		}),
		review,
	);

	// One document changed, with the hash of the changed one in the review.
	const changed = (
		label: string,
		change: Partial<Documents>,
		to: ObjectValue = {},
		valid = false,
	): void => {
		const others = { ...documents, ...change };
		check(label, answerWith(others), packageReview(others, to), valid);
	};
	const manifest = (label: string, value: unknown, to: ObjectValue = {}, valid = false): void =>
		changed(`manifest-${label}`, { manifest: canonicalize(value) }, to, valid);
	manifest("with-another-license", { ...packagedManifest, license: "MIT" }, {}, true);
	manifest("that-breaks-its-own-contract", { ...packagedManifest, dytest: 1 }, {}, true);
	manifest("of-another-plugin", { ...packagedManifest, id: "@example/other" });
	manifest("without-id", without(packagedManifest, "id"));
	manifest("of-another-version", { ...packagedManifest, version: "1.2.4" });
	manifest("without-version", without(packagedManifest, "version"));
	const egress = { profile: "gmail-v1" };
	manifest("with-other-hosts", { ...packagedManifest, egress });
	manifest(
		"with-other-hosts-and-their-hash",
		{ ...packagedManifest, egress },
		{ egressDigest: jcsSha256(egress) },
		true,
	);
	const nothing = { egressDigest: jcsSha256(null) };
	manifest("without-hosts", without(packagedManifest, "egress"), nothing);
	manifest("with-null-as-hosts", { ...packagedManifest, egress: null }, nothing);
	manifest(
		"with-a-list-as-hosts",
		{ ...packagedManifest, egress: [] },
		{ egressDigest: jcsSha256([]) },
	);
	const send = { render: "gmail-rfc5322" };
	manifest("with-another-way-to-send", { ...packagedManifest, send });
	manifest(
		"with-another-way-to-send-and-its-hash",
		{ ...packagedManifest, send },
		{ sendDigest: jcsSha256(send) },
		true,
	);
	manifest("without-a-way-to-send", without(packagedManifest, "send"));
	manifest(
		"without-a-way-to-send-and-its-hash",
		without(packagedManifest, "send"),
		{ sendDigest: null },
		true,
	);
	manifest("with-null-as-way-to-send", { ...packagedManifest, send: null }, { sendDigest: null });
	manifest("as-list", [packagedManifest]);
	manifest("as-text", "DYTEST");
	manifest("null", null);
	manifest("empty", {});

	const listing = (label: string, change: ObjectValue, to: ObjectValue = {}, valid = false): void =>
		changed(
			`inventory-${label}`,
			{ inventory: canonicalize({ ...packagedInventory, ...change }) },
			to,
			valid,
		);
	listing("of-another-archive", { integrity: `sha512-${"TESTDY".repeat(14)}Aw==` }, {}, true);
	listing("of-another-version", { version: "1.2.4" });
	listing("of-the-other-version-that-the-review-names", { version: "1.2.4" }, { version: "1.2.4" });
	listing("whose-entry-is-no-file", { entry: "dist/other.mjs" });
	listing("with-files-in-another-order", { files: [second, first, third] });
	listing("with-directory", { directory: "C:/DYTEST" });

	const { manifest: manifestText, inventory: inventoryText } = documents as {
		manifest: string;
		inventory: string;
	};
	for (const [member, text] of [
		["manifest", manifestText],
		["inventory", inventoryText],
	] as const)
		for (const [label, document] of [
			["with-spaces", JSON.stringify(JSON.parse(text), null, 2)],
			["with-a-line-break", `${text}\n`],
			["with-a-member-twice", text.replace("{", `{"version":"1.2.3",`)],
			["cut-off", text.slice(0, -1)],
			["with-a-byte-order-mark", `\uFEFF${text}`],
			["in-another-encoding", Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])],
		] as const)
			changed(`${member}-${label}`, { [member]: document });
	return cases;
}

export const generate = (): VectorFile[] => [
	{
		path: "device-api/plugin-package.json",
		content: {
			format: "draftyak.vectors.device-api.v1",
			description:
				"What the hashes in a plugin's review stand for: the answer with the plugin's manifest and its package, and which answer belongs to which review.",
			cases: packageCases(),
		},
	},
];
