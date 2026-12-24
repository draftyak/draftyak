import { createHash, sign } from "node:crypto";
import { canonicalize } from "@draftyak/protocol/jcs";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
	nativeAppAdmissionInputs,
	openNativeAppAdmission,
} from "../../src/installer/native-app-admission.ts";
import {
	BUNDLED_PLUGIN_IDS,
	nativePluginInstallerCatalogue,
} from "../../src/plugins/installer/index.ts";
import { noteModule } from "../lifecycle/composition-helpers.ts";
import {
	MODULE_PLUGIN,
	moduleBundle,
	ownedSession,
	pins,
} from "../lifecycle/module-plugin-helpers.ts";
import { refusal, type SessionFixture, sessionFixture } from "../lifecycle/session-helpers.ts";
import { type Bundle, bundle } from "../plugins/installer-fixtures.ts";

// An installed app that this process looks like it runs from: its trusted key and layout are
// generated, and its signed release and archives are kept in memory.
const app = await vi.hoisted(async () => {
	const { generateKeyPairSync } = await import("node:crypto");
	const { default: path } = await import("node:path");
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	const { execPath, execArgv } = process;
	const [, entry = ""] = process.argv;
	const root = path.resolve(import.meta.dirname, "../..");
	const trust = {
		version: "9.8.7",
		publicKeyDer: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
		executable: "bin/node",
		entry: "entry.mjs",
		module: "src/installer/native-app-admission.ts",
	};
	process.execPath = path.join(root, "bin", "node");
	process.execArgv = ["--disable-sigusr1"];
	process.argv[1] = path.join(root, trust.entry);
	vi.stubEnv("NODE_OPTIONS", "");
	vi.stubEnv("NODE_PATH", "");
	return {
		trust,
		privateKey,
		release: { manifest: Buffer.alloc(0), signature: Buffer.alloc(0) },
		archives: new Map<string, Buffer>(),
		restoreProcess(): void {
			process.execPath = execPath;
			process.execArgv = execArgv;
			process.argv[1] = entry;
			vi.unstubAllEnvs();
		},
	};
});
vi.mock("../../src/installer/native-app-trust.ts", () => ({ nativeAppReleaseTrust: app.trust }));
vi.mock("../../src/installer/native-app-files.ts", () => ({
	createNativeAppFiles: () => ({
		assertAvailable: () => undefined,
		readRelease: async () => app.release,
		verify: async () => undefined,
		archive: async (name: string) => app.archives.get(name),
		close: async () => undefined,
	}),
}));
beforeAll(() => app.restoreProcess());

/** Signs a release of the installed app that selects these packages. */
function install(v: 1 | 2, items: readonly Bundle[]): void {
	const { executable, entry, module, version } = app.trust;
	const bundles = items.map((item) => ({
		id: item.id,
		package: item.lock,
		archive: `bundles/${item.id}.tgz`,
		...(v === 2 && { expectedSurfaceDigest: "a".repeat(64) }),
	}));
	app.archives = new Map(items.map((item) => [`bundles/${item.id}.tgz`, item.archive]));
	const names = [executable, entry, module, ...app.archives.keys()];
	const manifest = Buffer.from(
		canonicalize({
			v,
			application: "draftyak",
			version,
			platform: process.platform,
			arch: process.arch,
			executable,
			entry,
			bundles,
			...(v === 2 && { candidates: [] }),
			files: names.map((path) => ({
				path,
				bytes: 0,
				sha256: createHash("sha256").digest("hex"),
			})),
		}),
	);
	const domain = Buffer.from(`DraftYak native application release v${v}\0`);
	const signature = sign(null, Buffer.concat([domain, manifest]), app.privateKey);
	app.release = { manifest, signature };
}

const own = BUNDLED_PLUGIN_IDS.map((id) => bundle(id));
const extra = moduleBundle("1.0.0");
let f: SessionFixture;
beforeEach(() => {
	f = sessionFixture();
});
afterEach(() => f.remove());

describe.each([1, 2] as const)("a signed v%s release", (v) => {
	it("holds the plugins of the session's module beside the hub's own", async () => {
		install(v, [...own, extra]);
		const { composition } = noteModule(f, { plugins: [MODULE_PLUGIN] });
		const session = await ownedSession(f, { composition, bundles: pins(...own, extra) });
		const ids = [...BUNDLED_PLUGIN_IDS, extra.id];
		const inputs = await nativeAppAdmissionInputs(await openNativeAppAdmission(session), session);
		expect(inputs.bundles.map(({ id }) => id)).toEqual(ids);
		const registry = await session.plugins();
		expect((await nativePluginInstallerCatalogue(session)).pins.map(({ id }) => id)).toEqual(ids);
		expect(await registry.stageBundled(extra.id, "1.0.0", extra.archive, 0)).toMatchObject({
			pluginId: extra.id,
			state: "staged",
		});
	});

	it("is refused when it holds more or less than the session admits", async () => {
		const unavailable = "Native application admission unavailable.";
		install(v, [...own, extra]);
		const plain = await ownedSession(f, { bundles: pins(...own) });
		await expect(openNativeAppAdmission(plain)).rejects.toThrow(unavailable);
		expect(await refusal(plain.plugins())).toMatchObject({ code: "PLUGINS_UNAVAILABLE" });
		await plain.close();

		install(v, own);
		const { composition } = noteModule(f, { plugins: [MODULE_PLUGIN] });
		const session = await f.open({ composition, bundles: pins(...own, extra) });
		await expect(openNativeAppAdmission(session)).rejects.toThrow(unavailable);
	});
});
