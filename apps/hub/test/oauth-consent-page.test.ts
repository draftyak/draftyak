import { createHash } from "node:crypto";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
	CONSENT_POLICY,
	consentPage,
	NOTICE_POLICY,
	noticePage,
	shownText,
} from "../src/oauth-as/consent/page.ts";
import type { ConsentRequest, ConsentView } from "../src/oauth-as/consent/state.ts";

const request: ConsentRequest = {
	id: "01KD5F0000000000000000DESK",
	clientId: "https://client.example/metadata.json",
	clientName: "Example client",
	redirectHost: "answers.example",
	loopbackOnly: false,
	scopes: ["inbox:read", "inbox:organize", "drafts:write", "outbox:propose"],
	preselected: ["inbox:read", "drafts:write", "outbox:propose"],
	requesterIp: "203.0.113.7",
	userAgent: "ExampleBrowser/1.0",
	requestedAt: 1_766_000_000_000,
	expiresAt: 1_766_000_600_000,
};
const page = (over: Partial<ConsentRequest> = {}): string =>
	consentPage("uid_1", {
		state: "pending",
		csrf: "page-token",
		code: "07",
		request: { ...request, ...over },
	});
const tags = (html: string): string[] => html.match(/<[^>]*>/g) ?? [];
const scripts = (html: string): string[] =>
	[...html.matchAll(/<script[^>]*>(.*?)<\/script>/gs)].map((match) => match[1] ?? "");
const chars = (...points: number[]): string => String.fromCodePoint(...points);
const MARK = chars(0xfffd);

describe("text from a client", () => {
	it("is cut to 256 characters, never through the middle of one", () => {
		expect(shownText("x".repeat(256))).toBe("x".repeat(256));
		expect(shownText("x".repeat(1_000))).toBe("x".repeat(256));
		expect(shownText("x".repeat(255) + chars(0x1f600))).toBe("x".repeat(255) + MARK);
	});

	it("shows a mark for what would hide or reorder it", () => {
		for (const point of [0x00, 0x0a, 0x7f, 0xad, 0x200b, 0x200e, 0x202e, 0x2066, 0xfeff, 0xe0041])
			expect(shownText(`a${chars(point)}b`)).toBe(`a${MARK}b`);
		expect(shownText(`a${chars(0xd800)}b`)).toBe(`a${MARK}b`);
	});

	it("is otherwise left as it is, without blanks at the ends", () => {
		const joined = chars(0x1f469, 0x200d, 0x1f4bb);
		for (const text of ["Example client", "a  b", "<b>&amp;</b>", joined])
			expect(shownText(text)).toBe(text);
		expect(shownText("  Example client ")).toBe("Example client");
	});

	it("is undefined when nothing of it would show", () => {
		for (const text of [undefined, "", "   ", chars(0x0a), chars(0x200b, 0x202e), chars(0x200d)])
			expect(shownText(text)).toBeUndefined();
		expect(shownText(chars(0x2800, 0x3000))).toBeUndefined();
	});
});

describe("consent page", () => {
	it("shows what the client claims, what it asks for and the code", () => {
		const html = page();
		expect(html).toContain('<strong id="client"><bdi>Example client</bdi></strong>');
		expect(html).toContain("DraftYak has not checked that name");
		expect(html).toContain('<strong id="host"><bdi>answers.<wbr>example</bdi></strong>');
		expect(html).toContain('<h2 id="code">07</h2>');
		const listed = [...html.matchAll(/<li>[^<]+\(<code>([^<]+)<\/code>\)<\/li>/g)];
		expect(listed.map((match) => match[1])).toEqual(request.scopes);
	});

	it("says that reading the inbox shows its accounts too", () => {
		expect(page({ scopes: ["inbox:read"] })).toContain(
			"<li>See the accounts you choose, and read their messages, drafts and contacts (<code>inbox:read</code>)</li>",
		);
	});

	it("leaves the rest of the record to the desktop", () => {
		const html = page().replaceAll("<wbr>", "");
		const { id, clientId, requesterIp, userAgent, requestedAt, expiresAt } = request;
		for (const value of [id, clientId, requesterIp, userAgent, requestedAt, expiresAt])
			expect(html).not.toContain(String(value));
	});

	const hostile = [
		"<script>alert(1)</script>",
		"</bdi></strong></p><h2 id=code>00</h2>",
		"</script><img src=x onerror=alert(1)>",
		'"><svg onload=alert(1)>',
		"' onmouseover='alert(1)",
		"&lt;b&gt; &amp; &#60;",
		"<!-- ",
	];
	it.each(hostile)("shows a client named %j as plain text", (name) => {
		const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" };
		const plain = { clientName: "Example client", redirectHost: "localhost" };
		for (const over of [
			{ ...plain, clientName: name },
			{ ...plain, redirectHost: name },
		]) {
			const html = page(over);
			expect(tags(html)).toEqual(tags(page(plain)));
			const [client, host] = [...html.matchAll(/<bdi>([^<]*)<\/bdi>/g)].map((match) =>
				(match[1] ?? "").replace(/&([^;]+);/g, (_, entity: string) => entities[entity] ?? ""),
			);
			expect({ clientName: client, redirectHost: host }).toEqual(over);
		}
	});

	it("lets a long host wrap at its dots, so that its end stays in sight", () => {
		expect(page({ redirectHost: "bank.example.long.example:8443" })).toContain(
			"<bdi>bank.<wbr>example.<wbr>long.<wbr>example:8443</bdi>",
		);
	});

	it("warns only about a client that is reached on the owner's own computer", () => {
		expect(page()).not.toContain('id="warning"');
		expect(page({ loopbackOnly: true })).toContain('<p id="warning"><strong>Warning:</strong>');
	});

	it("runs one script, allowed by its hash, and loads nothing else", () => {
		const html = page({ loopbackOnly: true });
		expect(scripts(html)).toHaveLength(1);
		expect(tags(html).filter((tag) => tag.startsWith("<script"))).toEqual([
			'<script data-csrf="page-token">',
		]);
		const hash = createHash("sha256")
			.update(scripts(html)[0] ?? "")
			.digest("base64");
		expect(CONSENT_POLICY).toBe(
			`default-src 'none'; script-src 'sha256-${hash}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
		);
		expect(html).not.toMatch(
			/<(?:base|embed|form|iframe|img|link|object|style)\b|\b(?:src|style|on\w+)=|:\/\//i,
		);
		expect([...html.matchAll(/href="([^"]*)"/g)].map((match) => match[1])).toEqual([
			"uid_1/finish",
		]);
	});

	const ended: Exclude<ConsentView["state"], "pending" | "gone">[] = [
		"approved",
		"denied",
		"refused",
	];
	it.each(ended)("shows no code or client once the request is %s, but still finishes", (state) => {
		const html = consentPage("uid_1", { state, csrf: "page-token" });
		expect(html).not.toMatch(/id="(?:client|host|scopes|code|warning)"/);
		expect(scripts(html)).toEqual(scripts(page()));
		expect(html).toContain('href="uid_1/finish"');
	});

	it("gives notices no script at all", () => {
		const html = noticePage("This sign-in has expired.");
		expect(html).toContain("<p>This sign-in has expired.</p>");
		expect(html).not.toMatch(/<script|<a /);
		expect(NOTICE_POLICY).toBe(
			"default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
		);
	});
});

/** Runs the page's own script. A reply is a state, an HTTP error, or no answer at all. */
async function run(...replies: (string | number | undefined)[]) {
	const left = [...replies];
	const asked: unknown[] = [];
	const visited: string[] = [];
	const waits: number[] = [];
	const timers: (() => void)[] = [];
	runInNewContext(scripts(page())[0] ?? "", {
		document: { currentScript: { dataset: { csrf: "page-token" } } },
		location: {
			pathname: "/oauth/interaction/uid_1",
			replace: (address: string) => visited.push(address),
		},
		fetch: async (address: string, options: { headers: object; cache: string }) => {
			asked.push({ address, headers: { ...options.headers }, cache: options.cache });
			const reply = left.shift();
			if (reply === undefined) throw new Error("offline");
			const status = typeof reply === "number" ? reply : 200;
			return { status, ok: status === 200, json: async () => ({ state: reply }) };
		},
		setTimeout: (callback: () => void, wait: number) => {
			timers.push(callback);
			waits.push(wait);
		},
	});
	for (let turn = 0; turn < replies.length; turn++) {
		await new Promise((resolve) => setImmediate(resolve));
		timers.shift()?.();
	}
	return { asked, visited, waits };
}

describe("consent page script", () => {
	it("asks with the page's token until the owner has answered, then finishes", async () => {
		const ask = {
			address: "/oauth/interaction/uid_1/status",
			headers: { "x-draftyak-csrf": "page-token" },
			cache: "no-store",
		};
		expect(await run("pending", "pending", "approved")).toEqual({
			asked: [ask, ask, ask],
			visited: ["/oauth/interaction/uid_1/finish"],
			waits: [2_000, 2_000],
		});
	});

	it.each(["denied", "refused", 403])("finishes at once on %s", async (reply) => {
		const { visited, waits } = await run(reply);
		expect(visited).toEqual(["/oauth/interaction/uid_1/finish"]);
		expect(waits).toEqual([]);
	});

	it("stays and asks again later when it gets no usable answer", async () => {
		const { visited, waits } = await run(429, 503, undefined, "pending", "denied");
		expect(waits).toEqual([5_000, 5_000, 5_000, 2_000]);
		expect(visited).toEqual(["/oauth/interaction/uid_1/finish"]);
	});
});
