import { createHash } from "node:crypto";
import type { McpScope } from "@draftyak/protocol/mcp/scopes";
import {
	DISPLAY_NAME_BLANK_RANGES,
	DISPLAY_NAME_HIDDEN_RANGES,
	DISPLAY_NAME_JOINER_RANGES,
} from "@draftyak/protocol/pairing";
import type { ConsentView } from "./state.ts";

const MAX_SHOWN_CHARS = 256;
const HIDDEN_MARK = String.fromCodePoint(0xfffd);
const among =
	(ranges: typeof DISPLAY_NAME_HIDDEN_RANGES) =>
	(char: string): boolean => {
		const point = char.codePointAt(0) ?? 0;
		return ranges.some(([first, last]) => point >= first && point <= last);
	};
const hidden = among(DISPLAY_NAME_HIDDEN_RANGES);
const unseen = among([
	...DISPLAY_NAME_HIDDEN_RANGES,
	...DISPLAY_NAME_BLANK_RANGES,
	...DISPLAY_NAME_JOINER_RANGES,
]);

/** Cuts a stranger's text and marks what would hide or reorder it. Undefined if nothing shows. */
export function shownText(text: string | undefined): string | undefined {
	const chars = [...(text ?? "").slice(0, MAX_SHOWN_CHARS).toWellFormed()];
	if (chars.every(unseen)) return undefined;
	const marked = chars.map((char) => (hidden(char) ? HIDDEN_MARK : char));
	return marked.join("").trim();
}

const ENTITIES: Readonly<Record<string, string>> = {
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
	'"': "&quot;",
	"'": "&#39;",
};
const escapeHtml = (text: string): string =>
	text.replace(/[&<>"']/g, (char) => ENTITIES[char] ?? "");
/** Can wrap after each dot, so that a long host doesn't push its own end out of sight. */
const hostHtml = (host: string): string => escapeHtml(host).replaceAll(".", ".<wbr>");

/** Asks for the state until the owner has answered, then lets /finish take the browser back. */
const POLL_SCRIPT = `(() => {
	const { csrf } = document.currentScript.dataset;
	const path = location.pathname;
	const poll = async () => {
		let wait = 5000;
		try {
			const response = await fetch(path + "/status", {
				headers: { "x-draftyak-csrf": csrf },
				cache: "no-store",
			});
			const state = response.status === 403 ? "gone" : response.ok && (await response.json()).state;
			if (state === "pending") wait = 2000;
			else if (state) return location.replace(path + "/finish");
		} catch {}
		setTimeout(poll, wait);
	};
	poll();
})();`;

const CLOSED = "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
export const NOTICE_POLICY: string = `default-src 'none'; ${CLOSED}`;
export const CONSENT_POLICY: string = [
	"default-src 'none'",
	`script-src 'sha256-${createHash("sha256").update(POLL_SCRIPT).digest("base64")}'`,
	"connect-src 'self'",
	CLOSED,
].join("; ");

type Shown = Exclude<ConsentView, { readonly state: "gone" }>;
const TITLES: Readonly<Record<Shown["state"], string>> = {
	pending: "Approve this sign-in on your desktop",
	approved: "Sign-in approved",
	denied: "Sign-in not approved",
	refused: "Too many sign-in requests",
};
const SCOPE_LABELS: Readonly<Record<McpScope, string>> = {
	"inbox:read": "See the accounts you choose, and read their messages, drafts and contacts",
	"inbox:organize": "Archive and label conversations, and mark them read",
	"drafts:write": "Write, change and discard drafts",
	"outbox:propose": "Ask you to approve sending a message",
};
const LOOPBACK_WARNING = `<p id="warning"><strong>Warning:</strong> this app can only be reached on your own computer, so any program there could be using its name. Continue only if you have just started this sign-in from a program you trust.</p>
`;

const layout = (title: string, body: string): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<meta name="color-scheme" content="light dark">
<title>DraftYak sign-in</title>
</head>
<body>
<h1>${title}</h1>
${body}
</body>
</html>
`;

function question({ code, request }: Extract<Shown, { readonly state: "pending" }>): string {
	const scopes = request.scopes.map(
		(scope) => `<li>${SCOPE_LABELS[scope]} (<code>${scope}</code>)</li>`,
	);
	return `<p>An app that calls itself <strong id="client"><bdi>${escapeHtml(request.clientName)}</bdi></strong> asks for access to your DraftYak inbox. DraftYak has not checked that name.</p>
<p>The answer goes to <strong id="host"><bdi>${hostHtml(request.redirectHost)}</bdi></strong>.</p>
${request.loopbackOnly ? LOOPBACK_WARNING : ""}<p>It asks to:</p>
<ul id="scopes">${scopes.join("")}</ul>
<p>To approve, type this code in DraftYak on your paired desktop:</p>
<h2 id="code">${code}</h2>
<p>If you did not start this sign-in, close this page.</p>`;
}

/** Strangers can reach this page: it holds what the client claims and asks for, and the code. */
export function consentPage(uid: string, view: Shown): string {
	const body =
		view.state === "pending"
			? question(view)
			: `<p>${view.state === "refused" ? "Try again later." : "Going back to the app."}</p>`;
	return layout(
		TITLES[view.state],
		`${body}
<noscript><p>Once you have answered on the desktop, <a href="${uid}/finish">go back to the app</a>.</p></noscript>
<script data-csrf="${view.csrf}">${POLL_SCRIPT}</script>`,
	);
}

export function noticePage(text: string): string {
	return layout("DraftYak sign-in", `<p>${text}</p>`);
}
