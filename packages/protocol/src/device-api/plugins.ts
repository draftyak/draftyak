import * as z from "zod";
import { patterned } from "../entities/common.ts";
import { jcsSha256, sha256Hex } from "../hash.ts";
import { isCanonical, parseStrict } from "../jcs.ts";
import { BASE64URL, fromBase64Url, Sha256Hex, Ulid } from "../scalars.ts";
import { OperationReview } from "./review.ts";

/** The selection that the person saw in the plugin list. */
export interface PluginDisableRequest {
	readonly registryId: string;
	readonly versionId: string;
	readonly registryGeneration: number;
}
/** The same plugin and version, switched off at the next generation. */
export interface PluginDisabled {
	readonly registryId: string;
	readonly versionId: string;
	readonly registryGeneration: number;
}
// The ids and generations have the forms of a plugin review's subject.
const selection = (registryGeneration: z.ZodInt) =>
	z
		.strictObject({ registryId: Ulid, versionId: Ulid, registryGeneration })
		.refine(({ registryId, versionId }) => registryId !== versionId, {
			message: "a plugin and its version have different ids",
		});
export const PluginDisableRequest: z.ZodType<PluginDisableRequest> = selection(
	z
		.int()
		.min(1)
		.max(Number.MAX_SAFE_INTEGER - 1)
		.meta({ description: "The generation of the selection that the person saw." }),
).meta({ id: "draftyak.device-api.PluginDisableRequest" });
export const PluginDisabled: z.ZodType<PluginDisabled> = selection(
	z
		.int()
		.min(2)
		.max(Number.MAX_SAFE_INTEGER)
		.meta({ description: "The generation after the change: the asked one plus 1." }),
).meta({ id: "draftyak.device-api.PluginDisabled" });

/** Whether `answer` says that exactly the selection that `request` names is off. */
export function checkPluginDisabled(answer: unknown, request: unknown): boolean {
	try {
		const off = PluginDisabled.safeParse(answer),
			asked = PluginDisableRequest.safeParse(request);
		return (
			off.success &&
			asked.success &&
			off.data.registryId === asked.data.registryId &&
			off.data.versionId === asked.data.versionId &&
			off.data.registryGeneration === asked.data.registryGeneration + 1
		);
	} catch {
		return false;
	}
}

/** The most bytes of a plugin's manifest as canonical JSON. */
export const PLUGIN_MANIFEST_MAX_BYTES = 262_144;
/** The most bytes of a `PluginInventory` as canonical JSON, more than its form can fill. */
export const PLUGIN_INVENTORY_MAX_BYTES = 393_216;
/** The most files of a plugin's package. */
export const PLUGIN_FILES_MAX = 1_024;
/** The most bytes of one of its files. */
export const PLUGIN_FILE_MAX_BYTES = 16_777_216;

const documentText = (bytes: number, description: string) =>
	z
		.string()
		.min(1)
		.max(Math.ceil((bytes * 4) / 3))
		.regex(BASE64URL)
		.meta({ description: `${description}, as unpadded base64url of its canonical JSON.` });
export interface PluginPackage {
	/** The operation that the review belongs to. */
	readonly id: string;
	readonly manifest: string;
	readonly inventory: string;
}
export const PluginPackage: z.ZodType<PluginPackage> = z
	.strictObject({
		id: Ulid,
		manifest: documentText(
			PLUGIN_MANIFEST_MAX_BYTES,
			"The plugin's manifest exactly as its package declares it",
		),
		inventory: documentText(PLUGIN_INVENTORY_MAX_BYTES, "The package and its files"),
	})
	.meta({ id: "draftyak.device-api.PluginPackage" });

// Relative, with `/` between the names, none of which is empty or starts with a dot.
const PackagePath = patterned(
	/^[A-Za-z0-9_@+-][A-Za-z0-9_@.+-]*(?:\/[A-Za-z0-9_@+-][A-Za-z0-9_@.+-]*)*$/,
	200,
);
export interface PluginInventory {
	readonly name: string;
	readonly version: string;
	/** The SHA-512 of the package's archive, as npm writes it. */
	readonly integrity: string;
	/** The file that the hub starts. */
	readonly entry: string;
	readonly files: readonly {
		readonly path: string;
		readonly bytes: number;
		readonly sha256: string;
	}[];
}
export const PluginInventory: z.ZodType<PluginInventory> = z
	.strictObject({
		name: patterned(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/, 214),
		version: patterned(/^[0-9A-Za-z.+-]+$/, 128),
		integrity: patterned(/^sha512-[A-Za-z0-9+/]{85}[AQgw]==$/, 95),
		entry: PackagePath,
		files: z
			.array(
				z.strictObject({
					path: PackagePath,
					bytes: z.int().min(0).max(PLUGIN_FILE_MAX_BYTES),
					sha256: Sha256Hex,
				}),
			)
			.min(1)
			.max(PLUGIN_FILES_MAX),
	})
	.refine(({ entry, files }) => files.some(({ path }) => path === entry), {
		message: "the entry is one of the files",
	})
	.refine(
		({ files }) =>
			files.every(({ path }, index) => index === 0 || (files[index - 1]?.path ?? path) < path),
		{ message: "the files stand in the order of their paths, each once" },
	)
	.meta({
		id: "draftyak.device-api.PluginInventory",
		description:
			"The package of a plugin and its files: what `inventory` of a PluginPackage holds. JSON " +
			"Schema can't state that the entry is one of the files, nor their order.",
	});

/** The document that `text` holds, if it is canonical and has this hash. */
function opened(text: string, sha256: string): unknown {
	const bytes = fromBase64Url(text);
	if (bytes === undefined || sha256Hex(bytes) !== sha256 || !isCanonical(bytes)) return undefined;
	return parseStrict(bytes);
}
const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Whether `answer` holds exactly the package that the review of a plugin's install or upgrade
 * stands for. Only from such an answer does a window show what the plugin may do. Whether the
 * manifest keeps its own contract isn't checked.
 */
export function checkPluginPackage(answer: unknown, review: unknown): boolean {
	try {
		const found = PluginPackage.safeParse(answer),
			operation = OperationReview.safeParse(review);
		if (!found.success || !operation.success || found.data.id !== operation.data.id) return false;
		const { kind, subject } = operation.data;
		if (kind !== "plugin.install" && kind !== "plugin.upgrade") return false;
		const { pluginId, to } = subject,
			manifest = opened(found.data.manifest, to.manifestDigest),
			inventory = PluginInventory.safeParse(opened(found.data.inventory, to.inventoryDigest));
		return (
			isObject(manifest) &&
			manifest.id === pluginId &&
			manifest.version === to.version &&
			isObject(manifest.egress) &&
			jcsSha256(manifest.egress) === to.egressDigest &&
			(Object.hasOwn(manifest, "send")
				? jcsSha256(manifest.send) === to.sendDigest
				: to.sendDigest === null) &&
			inventory.success &&
			inventory.data.version === to.version
		);
	} catch {
		return false;
	}
}
