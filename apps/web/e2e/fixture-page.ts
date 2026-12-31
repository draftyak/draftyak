import AxeBuilder from "@axe-core/playwright";
import {
	test as base,
	expect,
	type Locator,
	type Page,
	type PlaywrightTestArgs,
	type PlaywrightTestOptions,
	type PlaywrightWorkerArgs,
	type PlaywrightWorkerOptions,
	type TestType,
} from "@playwright/test";

/** Written out here, so that a looser policy in the build is noticed. */
const POLICY = [
	"default-src 'none'",
	"script-src 'self'",
	"style-src 'self'",
	"connect-src 'none'",
	"img-src 'none'",
	"frame-src 'none'",
	"object-src 'none'",
	"form-action 'none'",
	"base-uri 'none'",
	"frame-ancestors 'none'",
	"require-trusted-types-for 'script'",
	"trusted-types 'none'",
].join("; ");

/**
 * WebKit styles the inside of every <select> itself, and reports that against the page's policy:
 * with this text and with an event on the <select>. A page's own violation has its own event.
 */
const WEBKIT_SELECT =
	"Refused to apply a stylesheet because its hash, its nonce, or 'unsafe-inline' does not appear in the style-src directive of the Content Security Policy.";

/** What could load, run or lead somewhere. */
const ACTIVE =
	"a,area,audio,base,embed,frame,iframe,img,link,meta,object,script,style,video," +
	"[style],[src],[srcdoc],[href],[action],[formaction]";
/** The application's own link leads to its content, on the same page. */
const SKIP_LINK = '.app-frame__skip-link[href^="#"]';

export type FixtureTest = TestType<
	PlaywrightTestArgs & PlaywrightTestOptions & { guarded: undefined },
	PlaywrightWorkerArgs & PlaywrightWorkerOptions
>;

/** What each page did wrong. Only the guard's own tests use this: emptying it turns the guard off. */
export const problemsForGuardTests: WeakMap<Page, string[]> = new WeakMap();

/** The active elements that the screens put on the page. There should never be one. */
export function activeElements(page: Page): Promise<string[]> {
	return page
		.locator("#root *")
		.evaluateAll(
			(elements, { active, link }) =>
				elements
					.filter(
						(element) =>
							(element.matches(active) && !element.matches(link)) ||
							element.getAttributeNames().some((name) => name.startsWith("on")),
					)
					.map((element) => `element ${element.localName}`),
			{ active: ACTIVE, link: SKIP_LINK },
		);
}

/** Lets the page draw and run what the last step of a test has started, before a guard judges it. */
export async function settled(page: Page): Promise<void> {
	await page
		.evaluate(
			() =>
				new Promise<void>((done) => {
					// Two frames alone can be over in less than 20 ms.
					requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 50)));
				}),
		)
		// A page that goes away has nothing to wait for, and that it went is on the list.
		.catch(() => {});
}

export interface PageOptions {
	/** Where the page is opened, if that isn't its file. */
	readonly address?: string;
	/** What the server sends as the page's policy. Null for a page that has to bring its own. */
	readonly policy?: string | null;
	/** The tests open the page themselves, at a view that its address names after the #. */
	readonly views?: boolean;
}

interface Guard {
	readonly policy: string | null;
	readonly problems: readonly string[];
	/** Only while a test opens the page may it load its files. */
	opening: boolean;
}
const guards = new WeakMap<Page, Guard>();

/** Opens the page of a test at this address, or loads it once more. */
export async function openPage(page: Page, address?: string): Promise<void> {
	const guard = guards.get(page);
	if (guard === undefined) throw new Error("This page has no guard");
	guard.opening = true;
	const response = await (address === undefined ? page.reload() : page.goto(address));
	expect(response?.status()).toBe(200);
	// A second policy would hide what the page's own one lets through.
	expect(response?.headers()["content-security-policy"] ?? null).toBe(guard.policy);
	await expect(page.locator("meta[http-equiv=Content-Security-Policy]")).toHaveCount(
		guard.policy === null ? 1 : 0,
	);
	await page
		.locator("h1")
		.first()
		.waitFor({ timeout: 10_000 })
		.catch((cause: unknown) => {
			throw new Error(`The page did not open: ${guard.problems.join("; ")}`, { cause });
		});
	guard.opening = false;
}

/**
 * A test on one page of the build, which is open when the test starts. Whatever the test checks, it
 * fails if the page did anything in `problems` or shows an active element.
 */
export function fixtureTest(
	entry: `/${string}.html`,
	{ address: path = entry, policy = POLICY, views = false }: PageOptions = {},
): FixtureTest {
	return base.extend<{ guarded: undefined }>({
		guarded: [
			async ({ page, context, baseURL, browserName }, use) => {
				const address = new URL(path, baseURL);
				const webkit = browserName === "webkit";
				const assets: unknown = JSON.parse(process.env.DRAFTYAK_E2E_ALLOWED_PATHS ?? "null");
				if (
					!Array.isArray(assets) ||
					!assets.includes(entry) ||
					assets.some(
						(path) => path !== entry && path !== "/" && !/^\/[\w./-]+\.(?:js|css)$/.test(path),
					)
				)
					throw new Error("Start browser tests with the fixture runner");
				const problems: string[] = [];
				problemsForGuardTests.set(page, problems);
				const guard: Guard = { policy, problems, opening: false };
				guards.set(page, guard);
				page.on("pageerror", ({ name, message }) => problems.push(`error ${name}: ${message}`));
				page.on("console", (message) => {
					const own = webkit && message.text() === WEBKIT_SELECT;
					if (["error", "warning"].includes(message.type()) && !own)
						problems.push(`console ${message.text()}`);
				});
				page.on("dialog", (dialog) => {
					problems.push(`dialog ${dialog.type()}`);
					void dialog.dismiss().catch(() => {});
				});
				page.on("popup", (opened) => {
					problems.push("popup");
					void opened.close().catch(() => {});
				});
				page.on("download", (file) => problems.push(`download ${file.suggestedFilename()}`));
				page.on("websocket", () => problems.push("socket"));
				await page.addInitScript((select) => {
					addEventListener("securitypolicyviolation", (violation) => {
						const { target, effectiveDirective, blockedURI } = violation;
						// A <select> that has left the page by now isn't named. Chromium still reports a style
						// of the page's own there.
						const own = select && (target instanceof HTMLSelectElement || target === document);
						if (effectiveDirective !== "style-src-attr" || !own)
							console.error("policy violation", effectiveDirective, blockedURI);
					});
					const { open } = window;
					window.open = (...target) => {
						console.error("window.open");
						return open.apply(window, target);
					};
				}, webkit);
				await context.route("**/*", async (route) => {
					const request = route.request();
					const url = new URL(request.url());
					const type = url.pathname.endsWith(".js")
						? "script"
						: url.pathname.endsWith(".css")
							? "stylesheet"
							: "document";
					if (
						!guard.opening ||
						request.method() !== "GET" ||
						request.url().replace(/#.*$/, "") !== address.origin + url.pathname ||
						!assets.includes(url.pathname) ||
						request.resourceType() !== type
					) {
						problems.push(`request ${request.resourceType()} ${request.url()}`);
						await route.abort("aborted");
					} else await route.continue();
				});
				if (!views) await openPage(page, path);
				await use(undefined);
				await settled(page);
				expect(views ? page.url().replace(/#.*$/, "") : page.url()).toBe(address.href);
				const active = await activeElements(page);
				expect([...problems, ...active]).toEqual([]);
			},
			{ auto: true },
		],
	});
}

/** A test on the application's own page, whatever answers it. */
export const applicationTest: FixtureTest = fixtureTest("/index.html", {
	address: "/",
	policy: null,
	views: true,
});

/** What axe finds against WCAG 2.2 AA in a wide and a narrow window, light and dark. */
export async function expectAccessible(page: Page): Promise<void> {
	base.setTimeout(90_000);
	for (const width of [1280, 320])
		for (const colorScheme of ["light", "dark"] as const) {
			await page.setViewportSize({ width, height: 900 });
			await page.emulateMedia({ colorScheme });
			const { passes, violations } = await new AxeBuilder({ page })
				.withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
				.analyze();
			expect(passes.length).toBeGreaterThan(0);
			expect
				.soft(
					violations.map(({ id, nodes }) => ({ id, targets: nodes.map(({ target }) => target) })),
					`${width} pixels, ${colorScheme}`,
				)
				.toEqual([]);
		}
}

/** Moves to the next control. On macOS, WebKit only stops at buttons while Option is held. */
export function pressTab(page: Page): Promise<void> {
	const webkit = page.context().browser()?.browserType().name() === "webkit";
	return page.keyboard.press(webkit && process.platform === "darwin" ? "Alt+Tab" : "Tab");
}

/** Presses Tab until the control has the focus, and sees that the page shows where it is. */
export async function tabTo(page: Page, control: Locator): Promise<void> {
	for (let step = 0; step < 50; step++) {
		await pressTab(page);
		if (await control.evaluate((element) => element === document.activeElement)) break;
	}
	await expect(control).toBeFocused();
	await expect(control).not.toHaveCSS("outline-style", "none");
	await expect(control).not.toHaveCSS("outline-width", "0px");
}

export function fitsWindow(page: Page): Promise<boolean> {
	return page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
}
