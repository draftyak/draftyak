// @vitest-environment node
import { isBuiltin } from "node:module";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { build, mergeConfig, type Rolldown, type UserConfig } from "vite";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AppBuildError, verifyAppBundle } from "../build/verify-app-build.ts";
import appConfig from "../vite.config.ts";
import libraryConfig from "../vite.flags.config.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
// A cold production build of the whole application, on a machine that is busy with other tests.
const BUILD_TIME = 240_000;

type Output = Rolldown.OutputAsset | Rolldown.OutputChunk;
type Bundle = Record<string, unknown>;

async function buildInMemory(config: UserConfig): Promise<readonly Output[]> {
	vi.stubEnv("NODE_ENV", "production");
	const result = await build(
		mergeConfig(config, {
			configFile: false,
			mode: "production",
			root: ROOT,
			logLevel: "silent",
			build: { write: false, emptyOutDir: false },
		}),
	);
	return (Array.isArray(result) ? result : [result]).flatMap((entry) => {
		if (!("output" in entry)) throw new Error("DYTEST expected a completed build");
		return entry.output;
	});
}
function chunks(outputs: readonly Output[]): readonly Rolldown.OutputChunk[] {
	return outputs.filter((output) => output.type === "chunk");
}
const file = (id: string) => relative(ROOT, id).replaceAll("\\", "/");

afterEach(() => vi.unstubAllEnvs());

describe("the application's build", () => {
	let outputs: readonly Output[] = [];
	let page = "";
	const bundle = (): Bundle => Object.fromEntries(outputs.map((entry) => [entry.fileName, entry]));

	beforeAll(async () => {
		outputs = await buildInMemory(appConfig);
		const html = outputs.find((output) => output.fileName === "index.html");
		if (html?.type !== "asset") throw new Error("DYTEST missing page");
		page = String(html.source);
	}, BUILD_TIME);

	it("writes one page with one entry that passes the guard", () => {
		expect(() => verifyAppBundle(bundle())).not.toThrow();
		const entries = chunks(outputs).filter(({ isEntry }) => isEntry);
		expect(entries).toHaveLength(1);
		expect(entries[0]?.moduleIds.map(file)).toContain("src/main.tsx");
		expect(outputs.filter(({ fileName }) => fileName.endsWith(".html"))).toHaveLength(1);
		expect(page.match(/<script\b/gu)).toHaveLength(1);
		expect(page).toContain(`src="./${entries[0]?.fileName}"`);
		expect(page.match(/id="root"/gu)).toHaveLength(1);
		expect(page).toContain('<meta name="referrer" content="no-referrer"');
	});

	it("leaves the optional module out of the entry, in one chunk that the page loads later", () => {
		const entry = chunks(outputs).find(({ isEntry }) => isEntry);
		expect(entry?.moduleIds.map(file)).toContain("src/app/compositions.ts");
		const lazy = chunks(outputs).filter(({ isDynamicEntry }) => isDynamicEntry);
		expect(lazy).toHaveLength(1);
		expect(entry?.dynamicImports).toEqual(lazy.map(({ fileName }) => fileName));
		expect(entry?.imports).not.toContain(lazy[0]?.fileName);
	});

	it("needs no Node module and leaves no import to the browser", () => {
		for (const chunk of chunks(outputs)) {
			const used = Object.entries(chunk.modules).filter(([, { renderedLength }]) => renderedLength);
			for (const [id] of used) {
				expect(isBuiltin(id), id).toBe(false);
				expect(id).not.toContain("browser-external");
			}
			for (const target of [...chunk.imports, ...chunk.dynamicImports])
				expect(outputs.some(({ fileName }) => fileName === target)).toBe(true);
		}
	});

	it("turns off compiled schemas, which the page's policy forbids", () => {
		const modules = chunks(outputs).flatMap((chunk) => Object.entries(chunk.modules));
		const [, setting] = modules.find(([id]) => file(id) === "src/app/jitless-schemas.ts") ?? [];
		expect(setting?.renderedLength).toBeGreaterThan(0);
	});

	const withPage = (change: (html: string) => string) => (): Bundle => {
		const source = change(page);
		expect(source).not.toBe(page);
		return { ...bundle(), "index.html": { type: "asset", fileName: "index.html", source } };
	};
	it.each([
		[
			"an inline script",
			withPage((html) => html.replace("</body>", '<script type="module">alert(1)</script></body>')),
		],
		[
			"a second entry",
			(): Bundle => {
				const fileName = "assets/DYTEST-second.js";
				const second = {
					type: "chunk",
					fileName,
					code: "export const second = 1;",
					isEntry: true,
					imports: [],
					dynamicImports: [],
					referencedFiles: [],
					moduleIds: ["/DYTEST/second.ts"],
					modules: { "/DYTEST/second.ts": { renderedLength: 24 } },
				};
				return { ...bundle(), [fileName]: second };
			},
		],
		[
			"a script from a remote address",
			withPage((html) => html.replace('src="./', 'src="https://example.invalid/')),
		],
		[
			"a loosened policy",
			withPage((html) => html.replace("connect-src 'none'", "connect-src https:")),
		],
	])("is refused with %s", (_label, change) => {
		const changed = change();
		expect(() => verifyAppBundle(changed)).toThrowError(AppBuildError);
		// The configured build runs the same check, so it can't write such a page.
		const guard = (appConfig.plugins ?? [])
			.flat()
			.find((plugin) => plugin && "name" in plugin && plugin.name === "verify-app-build");
		const hook = (guard as { generateBundle?: { handler?: unknown } } | undefined)?.generateBundle;
		if (typeof hook?.handler !== "function") throw new Error("DYTEST missing guard");
		expect(() => Reflect.apply(hook.handler as () => void, {}, [{}, changed])).toThrowError(
			AppBuildError,
		);
	});
});

it(
	"still builds the component library with React left to its user",
	async () => {
		const built = chunks(await buildInMemory(libraryConfig));
		expect(built.map(({ fileName }) => fileName)).toEqual(["flags.js"]);
		expect(built[0]?.exports).toContain("FlagList");
		expect([...(built[0]?.imports ?? [])].sort()).toEqual([
			"react",
			"react/compiler-runtime",
			"react/jsx-runtime",
		]);
	},
	BUILD_TIME,
);
