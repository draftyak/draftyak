import { expect } from "@playwright/test";
import { activeElements, fixtureTest, problemsForGuardTests } from "./fixture-page.ts";

const test = fixtureTest("/index.html");

/** What a page does, and how the guard that every suite shares names it. */
const FORBIDDEN: readonly [name: string, problem: string, act: () => void][] = [
	[
		"makes HTML from a string",
		"console policy violation require-trusted-types-for",
		() => {
			try {
				document.body.innerHTML = "<b>DYTEST</b>";
			} catch {}
		},
	],
	[
		"styles an element inline",
		"console policy violation style-src-attr",
		() => {
			const heading = document.querySelector("h1");
			heading?.setAttribute("style", "color: red");
			// Otherwise the page also fails for the attribute itself.
			heading?.removeAttribute("style");
		},
	],
	[
		"loads a picture",
		"console policy violation img-src",
		() => {
			new Image().src = "data:image/gif;base64,R0lGODlhAQABAAAAACw=";
		},
	],
	[
		"calls a server",
		"console policy violation connect-src",
		() => {
			fetch("/index.html").catch(() => {});
		},
	],
	[
		"asks for another file after it opened",
		"request stylesheet",
		() => {
			const link = document.createElement("link");
			link.rel = "stylesheet";
			link.href = "/dytest.css";
			document.head.append(link);
		},
	],
	["loads itself again", "request document http://127.0.0.1:", () => location.reload()],
	[
		"leaves for another address",
		"request document https://outside.invalid/",
		() => location.assign("https://outside.invalid/"),
	],
	["opens a dialog", "dialog alert", () => alert("DYTEST")],
	["opens a window", "console window.open", () => void window.open("about:blank")],
	[
		"starts a download",
		"download dytest.txt",
		() => {
			const link = document.createElement("a");
			link.href = URL.createObjectURL(new Blob(["DYTEST"]));
			link.download = "dytest.txt";
			link.click();
		},
	],
	["logs an error", "console DYTEST", () => console.error("DYTEST")],
	[
		"doesn't catch an error",
		"error Error: DYTEST",
		() => {
			setTimeout(() => {
				throw new Error("DYTEST");
			});
		},
	],
];

for (const [name, problem, act] of FORBIDDEN)
	test.fail(`a page that ${name} fails its test`, async ({ page }) => {
		const problems = problemsForGuardTests.get(page) ?? [];
		await page.evaluate(act).catch(() => {});
		await expect
			.poll(() => problems.some((one) => one.startsWith(problem)))
			.toBe(true)
			.catch(() => {
				// Without the expected problem this test has to pass, which then counts as wrong.
				problems.length = 0;
			});
	});

test.fail("a page that fails after the last step of a test still fails it", async ({ page }) => {
	await page.evaluate(() => {
		requestAnimationFrame(() =>
			requestAnimationFrame(() => {
				throw new Error("DYTEST late");
			}),
		);
	});
});

test("active elements are found wherever the screens put them", async ({ page }) => {
	await page.evaluate(() => {
		const added = document.createElement("div");
		added.id = "dytest";
		const link = document.createElement("a");
		const handler = document.createElement("span");
		handler.setAttribute("ondytest", "");
		link.append(document.createElement("img"), handler);
		added.append(link);
		document.querySelector("#root > *")?.append(added);
	});
	expect(await activeElements(page)).toEqual(["element a", "element img", "element span"]);
	await page.evaluate(() => document.getElementById("dytest")?.remove());
});
