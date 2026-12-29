import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	packagedInventory,
	packagedManifest,
	packageReview,
	packageValues,
} from "../../scripts/vectors/device-api/plugin-package.ts";
import { checkPluginPackage, DEVICE_API_SCHEMAS } from "../../src/device-api.ts";
import { canonicalize } from "../../src/jcs.ts";
import { changedLinkAddress } from "../changed-link-address.ts";
import { startXcheck, type Xcheck } from "./xcheck.ts";

type ObjectValue = Record<string, unknown>;
const signs = [..."aA09.-_@+/\\= \n\u0430", "", "", "//", "/."];
const changes = fc.array(fc.tuple(fc.nat(100), fc.nat(1), fc.constantFrom(...signs)), {
	maxLength: 2,
});
const changed = (text: string, list: readonly (readonly [number, number, string])[]): string =>
	list.reduce((now, [at, removed, sign]) => {
		const start = at % (now.length + 1);
		return now.slice(0, start) + sign + now.slice(start + removed);
	}, text);

describe("cross-language answers that only the app fetches", () => {
	let checker: Xcheck;
	beforeAll(async () => {
		checker = await startXcheck();
	});
	afterAll(async () => {
		await checker?.close();
	});
	const rust = (action: string, fields: ObjectValue): Promise<unknown> =>
		checker.run("device-api", { action, ...fields });
	async function agreed(schema: string, value: ObjectValue): Promise<boolean> {
		const valid = DEVICE_API_SCHEMAS[schema]?.safeParse(value).success === true;
		expect(await rust("schema", { schema, value }), JSON.stringify(value)).toEqual({ valid });
		return valid;
	}
	it("agree on the address of a link with a few characters changed", {
		tags: ["requires:cargo"],
	}, async () => {
		const answers = { true: 0, false: 0 };
		await fc.assert(
			fc.asyncProperty(changedLinkAddress, async (address) => {
				const value = { messageId: "01JAZ3W3B6Q8M2V0G5T9K4X7RS", link: 1, address };
				answers[`${await agreed("MessageLink", value)}`]++;
			}),
			{ numRuns: 5_000 },
		);
		expect(answers.true).toBeGreaterThan(1_000);
		expect(answers.false).toBeGreaterThan(1_000);
	});
	it("agree on a plugin's package with a few characters and the order of its files changed", {
		tags: ["requires:cargo"],
	}, async () => {
		const answers = { true: 0, false: 0 };
		const paths = ["B", "_x", "a", "a-b", "a.b", "a/b", "a/b.mjs", "a0", "@c/d+e", "package.json"];
		await fc.assert(
			fc.asyncProperty(
				fc.uniqueArray(fc.constantFrom(...paths), { minLength: 1, maxLength: 4 }),
				fc.constantFrom("in order", "in order", "in order", "as drawn"),
				fc.constantFrom("name", "version", "integrity", "entry", "path"),
				changes,
				async (drawn, order, member, list) => {
					const listed = order === "in order" ? drawn.toSorted() : drawn;
					const [first = "a", ...others] = listed;
					const path = member === "path" ? changed(first, list) : first;
					const files = [path, ...others].map((name, index) => ({
						path: name,
						bytes: index,
						sha256: "1".repeat(64),
					}));
					const value: ObjectValue = { ...packagedInventory, entry: path, files };
					if (member !== "path") value[member] = changed(value[member] as string, list);
					const valid = await agreed("PluginInventory", value);
					const documents = {
						manifest: canonicalize(packagedManifest),
						inventory: canonicalize(value),
					};
					const answer = {
						...(packageValues.PluginPackage as ObjectValue),
						inventory: Buffer.from(documents.inventory).toString("base64url"),
					};
					const review = packageReview(documents);
					const shown = valid && value.version === packagedInventory.version;
					expect(checkPluginPackage(answer, review), documents.inventory).toBe(shown);
					expect(await rust("plugin-package", { answer, review }), documents.inventory).toEqual({
						valid: shown,
					});
					answers[`${shown}`]++;
				},
			),
			{ numRuns: 3_000 },
		);
		expect(answers.true).toBeGreaterThan(500);
		expect(answers.false).toBeGreaterThan(500);
	});
	it("agree on a manifest with a few characters changed", {
		tags: ["requires:cargo"],
	}, async () => {
		const answers = { true: 0, false: 0 };
		const inventory = canonicalize(packagedInventory);
		await fc.assert(
			fc.asyncProperty(
				fc.array(
					fc.tuple(fc.nat(), fc.nat(1), fc.constantFrom(...'aA01.-_/\\" {}[]:,\n', "", "\u00e9")),
					{ maxLength: 2 },
				),
				async (list) => {
					const manifest = changed(canonicalize(packagedManifest), list);
					const answer = {
						...(packageValues.PluginPackage as ObjectValue),
						manifest: Buffer.from(manifest).toString("base64url"),
					};
					const review = packageReview({ manifest, inventory });
					const valid = checkPluginPackage(answer, review);
					expect(await rust("plugin-package", { answer, review }), manifest).toEqual({ valid });
					answers[`${valid}`]++;
				},
			),
			{ numRuns: 3_000 },
		);
		expect(answers.true).toBeGreaterThan(500);
		expect(answers.false).toBeGreaterThan(500);
	});
});
