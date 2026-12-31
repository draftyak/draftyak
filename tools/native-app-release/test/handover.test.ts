import { createHash, generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.ts";
import {
	attachReleaseSignature,
	checkSignedRelease,
	finalizeNativeAppReleaseFromBundle,
	NativeAppReleaseBuilder,
	nativeAppReleaseBytes,
	releasePublicKey,
	requestReleaseSignature,
} from "../src/index.ts";
import {
	type Descriptor,
	type Fixture,
	integrityOf,
	pluginArchive,
	releaseFixture,
} from "./fixture.ts";

const MANIFEST = "release.manifest.json";
const SIGNATURE = "release.signature";
const NATIVE = "native/prebuilds/linux-x64.node";
const DOMAIN = "DraftYak native application release v1\0";
const STALE = "inventory.json does not describe exactly the other files of the stage";
const UNFIT = "the signature does not fit: another key made it, or it is for other bytes";
// Made for this run only. No release key is in this repository.
const owner = generateKeyPairSync("ed25519");
const stranger = generateKeyPairSync("ed25519");
const pem = (key: KeyObject): string => key.export({ type: "spki", format: "pem" }).toString();
const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const signed = (bytes: Uint8Array, key = owner): Buffer => sign(null, bytes, key.privateKey);

type Listed = Descriptor["bundles"][number]["package"];
const fixtures: Fixture[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(fixtures.splice(0).map((fixture) => fixture.remove()));
});

/** Describes the other files as bundle-hub does. */
async function inventory(f: Fixture): Promise<void> {
	const files = f
		.expected()
		.files.filter(
			(file) => file.path !== "inventory.json" && existsSync(path.join(f.root, file.path)),
		)
		.map(({ path, sha256, bytes }) => ({ path, sha256, bytes }));
	await f.put("inventory.json", `${JSON.stringify({ schemaVersion: 1, files }, null, 2)}\n`);
}

async function make(more: Readonly<Record<string, string>> = {}): Promise<Fixture> {
	const f = await releaseFixture();
	await f.put("node", "Synthetic Node DATA; never executed.\n");
	await f.put("LICENSE.node", "Synthetic licence.\n");
	await f.put("hub/hub.mjs", "export const synthetic = true;\n");
	await f.put(NATIVE, "Synthetic binding DATA; never loaded.\n");
	const bundle = {
		schemaVersion: 1,
		...more,
		version: f.descriptor.version,
		target: { platform: "linux", arch: "x64" },
		node: { binary: "node" },
		hub: { entry: "hub/hub.mjs" },
		native: { bindings: { "linux-x64": NATIVE } },
	};
	await f.put("bundle.json", `${JSON.stringify(bundle, null, 2)}\n`);
	await inventory(f);
	return f;
}

async function stage(more?: Readonly<Record<string, string>>): Promise<Fixture> {
	const f = await make(more);
	fixtures.push(f);
	return f;
}

const listing = (f: Fixture): string[] =>
	readdirSync(f.root, { recursive: true, encoding: "utf8" }).sort();
const remove = (f: Fixture, file: string): void => rmSync(path.join(f.root, file));
const requested = async (f: Fixture): Promise<Buffer> =>
	Buffer.from((await requestReleaseSignature(f.root, f.descriptor.bundles)).bytes);

describe("a request for the owner's signature", () => {
	it("has the exact bytes to sign and what to compare, and leaves the stage alone", async () => {
		const f = await stage();
		const before = listing(f);
		const { bytes, manifest, comparison } = await requestReleaseSignature(
			f.root,
			f.descriptor.bundles,
		);
		const expected = { ...f.expected(), executable: "node", entry: "hub/hub.mjs" };
		expect(manifest).toEqual(expected);
		expect(Buffer.from(bytes)).toEqual(
			Buffer.concat([Buffer.from(DOMAIN), nativeAppReleaseBytes(expected)]),
		);
		const digest = (file: string): string => sha256(f.payloads.get(file) ?? Buffer.alloc(0));
		const total = [...f.payloads.values()].reduce((sum, data) => sum + data.length, 0);
		expect(comparison.split("\n")).toEqual([
			"DraftYak 3.0.0 for linux x64",
			`${f.payloads.size} files, ${total} bytes`,
			"",
			"SHA-256 of the bytes to sign:",
			`${sha256(bytes)}  release.to-sign`,
			"",
			"SHA-256 of files in this release:",
			`${digest("inventory.json")}  inventory.json`,
			`${digest("node")}  node`,
			`${digest("hub/hub.mjs")}  hub/hub.mjs`,
			...f.descriptor.bundles.map(
				({ id, archive, package: { version } }) =>
					`${digest(archive)}  ${archive}  (${id} ${version})`,
			),
			"",
		]);
		expect(listing(f)).toEqual(before);
	});

	it.each<[string, (f: Fixture) => void | Promise<void>, string]>([
		["whose program was signed after its inventory", (f) => f.put(NATIVE, "signed later"), STALE],
		["with a file its inventory leaves out", (f) => f.put("hub/extra.mjs", "extra"), STALE],
		["without an inventory", (f) => remove(f, "inventory.json"), STALE],
		[
			"whose inventory describes the release manifest",
			(f) => {
				const text = readFileSync(path.join(f.root, "inventory.json"), "utf8");
				const { files } = JSON.parse(text);
				files.push({ path: MANIFEST, sha256: "0".repeat(64), bytes: 1 });
				return f.put("inventory.json", `${JSON.stringify({ schemaVersion: 1, files }, null, 2)}\n`);
			},
			STALE,
		],
		[
			"without bundle.json",
			(f) => remove(f, "bundle.json"),
			"the stage has no readable bundle.json",
		],
		[
			"with a broken bundle.json",
			(f) => f.put("bundle.json", "{"),
			"bundle.json is not valid JSON",
		],
	])("is refused for a stage %s", async (_, change, message) => {
		const f = await stage();
		await change(f);
		await expect(requested(f)).rejects.toThrow(message);
	});

	it("is refused for a development stage and for a plugin with another integrity", async () => {
		await expect(requested(await stage({ profile: "desktop-snapshot" }))).rejects.toThrow(
			"a stage with a profile is for development and is never released",
		);
		const f = await stage();
		await f.put("plugins/channel-slack.tgz", "another archive");
		await inventory(f);
		await expect(requested(f)).rejects.toThrow("does not have its listed integrity");
	});

	const gmail = "plugins/channel-gmail.tgz";
	const unlike = `${gmail} is not the package that the list of plugins describes: @draftyak/channel-gmail`;
	const packed = (changes: Readonly<Record<string, string>>): Buffer =>
		pluginArchive("channel-gmail", "1.1.0", changes);
	// The hub refuses the same at the person's computer, but only after the owner has signed.
	it.each<[string, { listed?: Partial<Listed>; archive?: Buffer }, string]>([
		[
			"another version in the list",
			{ listed: { version: "0.2.0" } },
			`${unlike} 0.2.0 with the entry dist/index.mjs`,
		],
		[
			"another entry in the list",
			{ listed: { entry: "dist/main.mjs" } },
			`${unlike} 1.1.0 with the entry dist/main.mjs`,
		],
		["another plugin's archive", { archive: pluginArchive("channel-slack", "1.1.0") }, unlike],
		["text in place of an archive", { archive: Buffer.from("text") }, unlike],
		[
			"a broken plugin manifest",
			{ archive: packed({ "draftyak.plugin.json": "{}" }) },
			`the hub would refuse ${gmail}`,
		],
		[
			"a plugin that needs an install",
			{ archive: packed({ "binding.gyp": "{}" }) },
			`the hub would refuse ${gmail}`,
		],
	])("is refused for %s", async (_, { listed, archive }, message) => {
		const f = await stage();
		const plugin = f.descriptor.bundles.find((row) => row.archive === gmail);
		if (!plugin) throw new Error("no such plugin");
		if (archive) {
			await f.put(gmail, archive);
			await inventory(f);
			plugin.package.integrity = integrityOf(archive);
		}
		Object.assign(plugin.package, listed);
		await expect(requested(f)).rejects.toThrow(message);
	});
});

describe("a stage that has release files", () => {
	const half = (...files: string[]): string =>
		`a signing of this stage stopped halfway: delete ${files.join(" and ")} from it, then run attach again`;
	const whole = Buffer.alloc(64);
	it.each<[string, Readonly<Record<string, string | Buffer>>, string]>([
		["an empty manifest only", { [MANIFEST]: "" }, half(MANIFEST)],
		["a signature only", { [SIGNATURE]: whole }, half(SIGNATURE)],
		["half a signature", { [MANIFEST]: "{}", [SIGNATURE]: "" }, half(MANIFEST, SIGNATURE)],
		["both files", { [MANIFEST]: "{}", [SIGNATURE]: whole }, "the stage is signed already"],
	])("is refused with %s, by both commands", async (_, files, message) => {
		const f = await stage();
		const bytes = await requested(f);
		for (const [file, data] of Object.entries(files)) await f.put(file, data);
		const before = listing(f);
		await expect(requested(f)).rejects.toThrow(message);
		await expect(
			attachReleaseSignature(f.root, bytes, signed(bytes), owner.publicKey),
		).rejects.toThrow(message);
		expect(listing(f)).toEqual(before);
	});
});

describe("the owner's signature", () => {
	it("completes the stage that was measured", async () => {
		const f = await stage();
		const before = listing(f);
		const bytes = await requested(f);
		const signature = signed(bytes);
		const manifest = await attachReleaseSignature(f.root, bytes, signature, owner.publicKey);
		expect(listing(f)).toEqual([...before, MANIFEST, SIGNATURE].sort());
		expect(readFileSync(path.join(f.root, MANIFEST))).toEqual(bytes.subarray(DOMAIN.length));
		expect(readFileSync(path.join(f.root, SIGNATURE))).toEqual(signature);
		expect(await checkSignedRelease(f.root, owner.publicKey)).toEqual(manifest);
	});

	it.each<[string, (bytes: Buffer) => { request?: Buffer; signature: Buffer }, string]>([
		["from another key", (bytes) => ({ signature: signed(bytes, stranger) }), UNFIT],
		[
			"for the manifest without its prefix",
			(bytes) => ({ signature: signed(bytes.subarray(DOMAIN.length)) }),
			UNFIT,
		],
		[
			"for a request that changed since",
			(bytes) => ({
				request: Buffer.from(bytes.toString().replace('"3.0.0"', '"3.0.1"')),
				signature: signed(bytes),
			}),
			UNFIT,
		],
		["of 63 bytes", (bytes) => ({ signature: signed(bytes).subarray(1) }), "the 64 bytes"],
		[
			"in base64",
			(bytes) => ({ signature: Buffer.from(signed(bytes).toString("base64")) }),
			"the 64 bytes",
		],
		[
			"for bytes that are no request",
			() => ({ request: Buffer.from("other"), signature: signed(Buffer.from("other")) }),
			"release.to-sign is not a signing request",
		],
	])("%s is refused and changes nothing", async (_, make, message) => {
		const f = await stage();
		const before = listing(f);
		const bytes = await requested(f);
		const { request = bytes, signature } = make(bytes);
		await expect(
			attachReleaseSignature(f.root, request, signature, owner.publicKey),
		).rejects.toThrow(message);
		expect(listing(f)).toEqual(before);
	});

	it.each<[string, (f: Fixture) => void | Promise<void>, string]>([
		["a changed file", (f) => f.put(NATIVE, "other"), `${NATIVE} differs`],
		["a missing file", (f) => remove(f, "LICENSE.node"), "LICENSE.node is missing"],
		["an extra file", (f) => f.put("hub/extra.mjs", ""), "hub/extra.mjs is not what was signed"],
		[
			"a file and an inventory that changed together",
			async (f) => {
				await f.put("hub/hub.mjs", "export const other = true;\n");
				await inventory(f);
			},
			"hub/hub.mjs differs",
		],
	])("is refused when the stage has %s since the request", async (_, change, message) => {
		const f = await stage();
		const bytes = await requested(f);
		await change(f);
		const before = listing(f);
		await expect(
			attachReleaseSignature(f.root, bytes, signed(bytes), owner.publicKey),
		).rejects.toThrow(message);
		expect(listing(f)).toEqual(before);
	});

	it("is not enough when the signed manifest leaves the inventory out of date", async () => {
		const f = await stage();
		const { manifest } = await requestReleaseSignature(f.root, f.descriptor.bundles);
		const files = manifest.files.map((file) =>
			file.path === "inventory.json" ? { ...file, sha256: "0".repeat(64) } : file,
		);
		const bytes = Buffer.concat([
			Buffer.from(DOMAIN),
			nativeAppReleaseBytes({ ...manifest, files }),
		]);
		await expect(
			attachReleaseSignature(f.root, bytes, signed(bytes), owner.publicKey),
		).rejects.toThrow(STALE);
	});

	it("is checked with the public half of an Ed25519 key only", () => {
		expect(releasePublicKey(pem(owner.publicKey)).equals(owner.publicKey)).toBe(true);
		const secret = owner.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
		for (const text of [secret, `${pem(owner.publicKey)}${secret}`])
			expect(() => releasePublicKey(text)).toThrow("this is a private key");
		const ec = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey;
		for (const text of [pem(ec), "", "ssh-ed25519 AAAA", "-----BEGIN PUBLIC KEY-----\nAAAA\n"])
			expect(() => releasePublicKey(text)).toThrow("must be an Ed25519 key as PEM");
	});
});

describe("a signed stage", () => {
	let made: Fixture;
	let count = 0;
	beforeAll(async () => {
		made = await make();
		const bytes = await requested(made);
		await attachReleaseSignature(made.root, bytes, signed(bytes), owner.publicKey);
	}, 120_000);
	afterAll(() => made.remove());
	const copy = (): string => {
		const root = path.join(made.container, `copy-${++count}`);
		cpSync(made.root, root, { recursive: true });
		return root;
	};
	const put = (root: string, file: string, data: string | Uint8Array): void =>
		writeFileSync(path.join(root, file), data);

	it.each<[string, (root: string) => void, string]>([
		["a changed file", (root) => put(root, "hub/hub.mjs", "changed"), "hub/hub.mjs differs"],
		[
			"a missing file",
			(root) => rmSync(path.join(root, "LICENSE.node")),
			"LICENSE.node is missing",
		],
		["an extra file", (root) => put(root, "extra.txt", ""), "extra.txt is not what was signed"],
		[
			"no manifest",
			(root) => rmSync(path.join(root, MANIFEST)),
			`the stage has no readable ${MANIFEST}`,
		],
		[
			"no signature",
			(root) => rmSync(path.join(root, SIGNATURE)),
			`the stage has no readable ${SIGNATURE}`,
		],
		["another signature", (root) => put(root, SIGNATURE, Buffer.alloc(64, 1)), UNFIT],
		[
			"a broken manifest",
			(root) => put(root, MANIFEST, "{}"),
			`${MANIFEST} is not a release manifest`,
		],
		[
			"another version in its manifest",
			(root) => {
				const text = readFileSync(path.join(root, MANIFEST), "utf8");
				put(root, MANIFEST, text.replace('"3.0.0"', '"3.0.1"'));
			},
			UNFIT,
		],
	])("with %s is refused", async (_, change, message) => {
		const root = copy();
		change(root);
		await expect(checkSignedRelease(root, owner.publicKey)).rejects.toThrow(message);
	});

	it("is refused with another public key", async () => {
		await expect(checkSignedRelease(copy(), stranger.publicKey)).rejects.toThrow(UNFIT);
	});

	it("is refused when the owner signed it with an inventory that is out of date", async () => {
		const f = await stage();
		await f.put("hub/extra.mjs", "extra");
		const bundle = JSON.parse(readFileSync(path.join(f.root, "bundle.json"), "utf8"));
		const builder = new NativeAppReleaseBuilder(f.root);
		const { bundles } = f.descriptor;
		await finalizeNativeAppReleaseFromBundle(builder, bundle, bundles, owner.privateKey);
		await builder.close();
		await expect(checkSignedRelease(f.root, owner.publicKey)).rejects.toThrow(STALE);
	});
});

describe("the command line", () => {
	const quiet = () => ({
		log: vi.spyOn(console, "log").mockImplementation(() => {}),
		error: vi.spyOn(console, "error").mockImplementation(() => {}),
	});
	async function folder(): Promise<{ f: Fixture; at: (name: string) => string }> {
		const f = await stage();
		const at = (name: string): string => path.join(f.container, name);
		writeFileSync(at("plugins.json"), JSON.stringify(f.descriptor.bundles));
		writeFileSync(at("public.pem"), pem(owner.publicKey));
		return { f, at };
	}

	it("stops for the signature, then takes it", async () => {
		const { log, error } = quiet();
		const { f, at } = await folder();
		const before = listing(f);
		const request = ["request", "--stage", f.root, "--plugins", at("plugins.json")];
		expect(await main([...request, "--out", at("request")])).toBe(0);
		expect(readdirSync(at("request")).sort()).toEqual(["compare.txt", "release.to-sign"]);
		const bytes = readFileSync(path.join(at("request"), "release.to-sign"));
		expect(bytes).toEqual(await requested(f));
		const text = readFileSync(path.join(at("request"), "compare.txt"), "utf8");
		expect(text).toContain(`${sha256(bytes)}  release.to-sign`);
		expect(log.mock.lastCall?.[0]).toContain(text);
		expect(listing(f)).toEqual(before);

		writeFileSync(at("signature"), signed(bytes));
		const attach = ["attach", "--stage", f.root, "--request", at("request")];
		const rest = ["--signature", at("signature"), "--public-key", at("public.pem")];
		expect(await main(["--", ...attach, ...rest])).toBe(0);
		expect(log.mock.lastCall).toEqual(["the stage is signed: DraftYak 3.0.0 for linux x64"]);
		expect(error).not.toHaveBeenCalled();
		await checkSignedRelease(f.root, owner.publicKey);
	});

	it("leaves a folder alone that takes the name of --out while the stage is read", async () => {
		const { error } = quiet();
		const { f, at } = await folder();
		const before = readdirSync(f.container);
		const request = ["request", "--stage", f.root, "--plugins", at("plugins.json")];
		const running = main([...request, "--out", at("request")]);
		// The command looked for this name before it first waited.
		mkdirSync(at("request"));
		expect(await running).toBe(1);
		expect(error.mock.lastCall).toEqual([
			"native-app-release: --out appeared while the stage was read",
		]);
		expect(readdirSync(f.container).sort()).toEqual([...before, "request"].sort());
		expect(readdirSync(at("request"))).toEqual([]);
	});

	it("refuses in words that name no local path, and leaves nothing behind", async () => {
		const { log, error } = quiet();
		const { f, at } = await folder();
		const secret = owner.privateKey.export({ type: "pkcs8", format: "pem" });
		writeFileSync(at("private.pem"), secret);
		writeFileSync(at("broken.json"), "{");
		writeFileSync(at("none.json"), "[]");
		const before = [readdirSync(f.container).sort(), listing(f)];
		const request = (change: Record<string, string> = {}): string[] => {
			const values = { stage: f.root, plugins: at("plugins.json"), out: at("request"), ...change };
			return [
				"request",
				...Object.entries(values).flatMap(([name, value]) => [`--${name}`, value]),
			];
		};
		const cases: [string[], string][] = [
			[[], "the command must be request or attach"],
			[["sign"], "the command must be request or attach"],
			[["request", "attach"], "the command must be request or attach"],
			[["request"], "--stage is required"],
			[["attach", "--stage", f.root], "--request is required"],
			[["request", "--key", "x"], "Unknown option '--key'"],
			[request({ stage: at("missing") }), "--stage must be an existing folder"],
			[request({ out: at("missing/out") }), "the folder of --out must be an existing folder"],
			[request({ out: at("public.pem") }), "--out must be a new folder"],
			[request({ out: path.join(f.root, "request") }), "--out must not be inside the stage"],
			[request({ out: path.join(f.root, "..request") }), "--out must not be inside the stage"],
			[request({ plugins: at("missing") }), "--plugins is not a readable file"],
			[request({ plugins: at("broken.json") }), "--plugins is not valid JSON"],
			[request({ plugins: at("none.json") }), "not five plugins are listed"],
			// No system has names this long, and its own refusal names both paths.
			[request({ out: at("x".repeat(300)) }), "failed with E"],
			[
				[
					"attach",
					"--stage",
					f.root,
					"--request",
					at("none"),
					"--signature",
					"x",
					"--public-key",
					"x",
				],
				"release.to-sign in --request is not a readable file",
			],
		];
		for (const [args, message] of cases) {
			expect(await main(args), message).toBe(1);
			expect(error.mock.lastCall?.[0], message).toContain(`native-app-release: `);
			expect(error.mock.lastCall?.[0], message).toContain(message);
			expect(error.mock.lastCall?.[0], message).not.toContain(path.basename(f.container));
		}
		expect([readdirSync(f.container).sort(), listing(f)]).toEqual(before);

		expect(await main(request())).toBe(0);
		writeFileSync(
			at("signature"),
			signed(readFileSync(path.join(at("request"), "release.to-sign"))),
		);
		const attach = ["attach", "--stage", f.root, "--request", at("request")];
		const rest = ["--signature", at("signature"), "--public-key", at("private.pem")];
		expect(await main([...attach, ...rest])).toBe(1);
		expect(error.mock.lastCall?.[0]).toContain("this is a private key");
		expect(listing(f)).toEqual(before[1]);
		log.mockClear();
		expect(await main(["--help"])).toBe(0);
		expect(log.mock.lastCall?.[0]).toMatch(/^usage: .*cli\.ts <command>/);
	});
});
