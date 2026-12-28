import { createHash, generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	globSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { GMAIL_PLUGIN_MANIFEST } from "@draftyak/channel-gmail/manifest";
import { canonicalize } from "@draftyak/protocol/jcs";
import { build } from "tsdown";
import {
	buildGmailArtifact,
	type GmailArtifact,
} from "../../../../plugins/channel-gmail/scripts/artifact.ts";
import { preparePinnedPackage } from "../../src/artifacts/index.ts";
import { validateDiscovery } from "../../src/plugins/discovery/surface.ts";
import type { NativeReleaseV2 } from "../../src/plugins/installer/native-release-v2.ts";
import { BUNDLED_PLUGIN_IDS } from "../../src/plugins/installer/policy.ts";
import hubBuild from "../../tsdown.config.ts";
import { selfContained } from "../../tsdown.hub.config.ts";
import { bundle } from "../plugins/installer-fixtures.ts";
import {
	epoch,
	harness,
	makeRoots,
	recordingHost,
	ulid,
	writeBundle,
} from "../plugins/supervisor-helpers.ts";
import { nativeBinding } from "../store/helpers.ts";

const HUB = path.resolve(import.meta.dirname, "../..");
const GMAIL = "channel-gmail";
const VERSION = "9.8.7";
const ENTRY = "entry.mjs";
const EXECUTABLE = `runtime/${path.basename(process.execPath)}`;
const DOMAIN = Buffer.from("DraftYak native application release v2\0");

/** The hub as the desktop app installs it, except for its start file and who signed it. */
export interface Stage {
	readonly executable: string;
	readonly entry: string;
	/** The version of its Gmail plugin, the only one that is more than a placeholder. */
	readonly gmail: string;
	remove(): void;
}

/** Builds the hub's one file from its source, with two modules replaced. */
async function buildHub(app: string, publicKey: KeyObject): Promise<void> {
	const source = (name: string): string => path.join(HUB, "src", name);
	const session = source("lifecycle/session.ts");
	const trust = {
		version: VERSION,
		publicKeyDer: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
		executable: EXECUTABLE,
		entry: ENTRY,
		module: ENTRY,
	};
	const modules: Readonly<Record<string, string>> = {
		[source("installer/native-app-trust.ts")]: `
			export const nativeAppReleaseTrust = Object.freeze(${JSON.stringify(trust)});`,
		// The hub's own functions, and the session that the device API opens is passed on.
		"\0passes-on-session": `
			import { openHubSession as open } from ${JSON.stringify(session)};
			import { passOn } from ${JSON.stringify(path.join(import.meta.dirname, "opened-session.ts"))};
			export * from ${JSON.stringify(session)};
			export async function openHubSession(options) {
				const session = await open(options);
				passOn(session);
				return session;
			}`,
	};
	const used: string[] = [];
	const common = {
		...selfContained,
		config: false,
		cwd: HUB,
		outDir: app,
		logLevel: "warn",
	} as const;
	await build({
		...common,
		tsconfig: path.resolve(HUB, "../../tsconfig.base.json"),
		entry: { entry: path.join(import.meta.dirname, "start.ts") },
		plugins: [
			{
				name: "whole-hub-stage",
				resolveId(id, importer = "") {
					const asked = path.resolve(path.dirname(importer), id);
					if (asked === session && path.normalize(importer) === source("api/device/context.ts"))
						return "\0passes-on-session";
				},
				load(id) {
					const name = id.startsWith("\0") ? id : path.normalize(id);
					if (Object.hasOwn(modules, name)) used.push(name);
					return modules[name];
				},
			},
		],
	});
	if (used.sort().join() !== Object.keys(modules).sort().join())
		throw new Error("The stage replaced other modules than it should");
	await build({ ...common, entry: { "worker-entry": "@draftyak/content/worker-entry" } });
}

/** What the plugin answers when it starts. A release says it in advance, under its signature. */
async function surfaceOf({ archive, lock }: GmailArtifact): Promise<string> {
	const files = [...preparePinnedPackage(archive, lock).files].map(([name, content]) => ({
		path: name,
		content: Buffer.from(content),
	}));
	let digest: string | undefined;
	const roots = makeRoots();
	try {
		const { supervisor } = await harness(roots, recordingHost());
		try {
			const activation = await supervisor.activate(
				{
					pluginId: GMAIL,
					generation: "1",
					bundle: writeBundle(path.join(roots.bundles, GMAIL), files, lock.entry),
					manifest: GMAIL_PLUGIN_MANIFEST,
					acceptSurface({ discover, tools }) {
						const found = validateDiscovery("channel", discover, tools);
						if (found.ok) digest = found.digest;
						return found.ok;
					},
				},
				{ epoch: epoch() },
			);
			await activation.instance(ulid(), { accountMode: "full" }).callTool("channel_describe", {});
		} finally {
			await supervisor.close();
		}
	} finally {
		roots.cleanup();
	}
	if (digest === undefined) throw new Error("The Gmail plugin doesn't answer as a channel");
	return digest;
}

export async function buildStage(): Promise<Stage> {
	const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "draftyak-whole-hub-")));
	const remove = (): void => rmSync(root, { recursive: true, force: true, maxRetries: 5 });
	try {
		const app = path.join(root, "app");
		const place = (name: string): string => {
			const target = path.join(app, name);
			mkdirSync(path.dirname(target), { recursive: true });
			return target;
		};
		const { privateKey, publicKey } = generateKeyPairSync("ed25519");
		await buildHub(app, publicKey);
		copyFileSync(process.execPath, place(EXECUTABLE));
		chmodSync(path.join(app, EXECUTABLE), 0o700);
		copyFileSync(nativeBinding, place(`native/${process.platform}-${process.arch}.node`));
		for (const { from, to } of hubBuild.copy as readonly Record<"from" | "to", string>[])
			for (const file of globSync(from, { cwd: HUB }))
				copyFileSync(
					path.join(HUB, file),
					place(path.join(path.relative("dist", to), path.basename(file))),
				);

		const gmail = await buildGmailArtifact();
		const surface = await surfaceOf(gmail);
		const bundles = BUNDLED_PLUGIN_IDS.map((id) => {
			const { archive, lock } = id === GMAIL ? gmail : bundle(id);
			const name = `bundles/${id}.tgz`;
			writeFileSync(place(name), archive);
			const expectedSurfaceDigest = id === GMAIL ? surface : "a".repeat(64);
			return { id, package: lock, archive: name, expectedSurfaceDigest };
		});
		const files = readdirSync(app, { recursive: true, withFileTypes: true })
			.filter((entry) => entry.isFile())
			.map((entry) => {
				const file = path.join(entry.parentPath, entry.name);
				const content = readFileSync(file);
				return {
					path: path.relative(app, file).replaceAll(path.sep, "/"),
					bytes: content.length,
					sha256: createHash("sha256").update(content).digest("hex"),
				};
			});
		const release: NativeReleaseV2 = {
			v: 2,
			application: "draftyak",
			version: VERSION,
			platform: process.platform as NativeReleaseV2["platform"],
			arch: process.arch as NativeReleaseV2["arch"],
			executable: EXECUTABLE,
			entry: ENTRY,
			bundles,
			candidates: [],
			files,
		};
		const manifest = Buffer.from(canonicalize(release));
		writeFileSync(path.join(app, "release.manifest.json"), manifest);
		writeFileSync(
			path.join(app, "release.signature"),
			sign(null, Buffer.concat([DOMAIN, manifest]), privateKey),
		);
		return {
			executable: path.join(app, EXECUTABLE),
			entry: path.join(app, ENTRY),
			gmail: gmail.lock.version,
			remove,
		};
	} catch (error) {
		remove();
		throw error;
	}
}
