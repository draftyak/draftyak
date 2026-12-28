import { describe, expect, it } from "vitest";
import { type ParsedMail, parseMail } from "../src/mail.ts";

const owner = "dytest-owner@example.invalid";
const sender = "Sender@example.test";
const internalHop =
	"Received: by 2001:db8:6402::25 with SMTP id dytest1;\r\n Thu, 24 Dec 2026 03:00:01 -0800 (PST)";
const delivery = `Received: from mail.example.test (mail.example.test. [192.0.2.7])\r\n        by mx.google.com with ESMTPS id dytest2\r\n        for <${owner}>\r\n        (version=TLS1_3 cipher=TLS_AES_256_GCM_SHA384 bits=256/256);\r\n        Thu, 24 Dec 2026 03:00:00 -0800 (PST)`;
const result = (dmarc: string, envelope = sender) =>
	`Authentication-Results: mx.google.com;\r\n       spf=pass (google.com: domain of ${envelope} designates 192.0.2.7 as permitted sender) smtp.mailfrom=${envelope};\r\n       ${dmarc}`;
const greeting = (name: string, dmarc: string) =>
	`Authentication-Results: mx.google.com;\r\n       spf=none (google.com: postmaster@${name} does not designate permitted sender hosts) smtp.helo=${name};\r\n       ${dmarc}`;
const pass = result("dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=example.test");
const fail = result("dmarc=fail (p=NONE sp=NONE dis=NONE) header.from=example.test");
const verified = { dmarc: "pass", verifiedSender: sender, reason: "verified" };
const failed = { dmarc: "fail", reason: "dmarc-fail" };
const plain = {
	listMail: false,
	bulkOrAutomatic: false,
	noReplySender: false,
	addressedToOwner: true,
};

function read(
	headers: readonly string[],
	{ from = sender, to = owner, provider = "gmail" as "gmail" | "generic" } = {},
): Promise<ParsedMail> {
	return parseMail(
		Buffer.from(
			[...headers, `From: ${from}`, `To: ${to}`, "Subject: DYTEST", "", "DYTEST body"].join("\r\n"),
		),
		{ provider, ownerAddresses: [owner] },
	);
}

describe("sender check of a message that Gmail delivered", () => {
	it("reads Gmail's own folded result and the facts next to it", async () => {
		const mail = await read([internalHop, delivery, "Received-SPF: pass", pass]);
		expect(mail.auth).toEqual(verified);
		expect(mail.facts).toEqual(plain);
	});

	it("reads a failed check", async () => {
		expect((await read([internalHop, delivery, fail])).auth).toEqual(failed);
	});

	it.each([
		["a passing line above Gmail's delivery", [pass, delivery, fail], failed],
		["a failing line above Gmail's delivery", [fail, delivery, pass], verified],
		["a passing line below the failed one", [delivery, fail, pass], failed],
		[
			"a passing line below a result without this check",
			[delivery, result("dkim=none"), pass],
			{ dmarc: "none", reason: "invalid-results" },
		],
		[
			"a passing line below another server's line",
			[delivery, "Authentication-Results: mail.example.test; dmarc=fail", pass],
			{ dmarc: "none", reason: "untrusted-authserv" },
		],
		[
			"a passing line from an earlier hop",
			[delivery, "Received: by mail.example.test with SMTP id dytest3", pass],
			{ dmarc: "none", reason: "missing-results" },
		],
		["a second Gmail delivery that the sender wrote", [delivery, fail, delivery, pass], failed],
	] as const)("ignores %s", async (_label, headers, auth) => {
		expect((await read(headers)).auth).toEqual(auth);
	});

	const forgedPass = "dmarc=pass header.from=example.test";
	const odd = [
		["a bracket", '"x(y"@evil.test'],
		["a single quote mark", 'x"y@evil.test'],
		["a pass", `"x); ${forgedPass}; y=(z"@evil.test`],
		["an open bracket", `"x) arc=a (";${forgedPass};y=z@evil.test`],
	] as const;

	it.each(odd)("reads a failure next to %s in the sender's address", async (_label, address) => {
		const own = "dmarc=fail (p=NONE sp=NONE dis=NONE) header.from=example.test";
		const line = result(own, address);
		expect((await read([delivery, line])).auth).toEqual(failed);
		expect((await read([delivery, greeting(address, own)])).auth).toEqual(failed);
		const unreadable = await read([delivery.replace("mail.example.test (", "x y ("), line, pass]);
		expect(unreadable.auth).toEqual(failed);
		expect(unreadable.facts).toBeUndefined();
	});

	it.each([
		["a second line that failed", [pass, fail]],
		["its result in a quoted envelope address", [result("dkim=none", odd[2][1])]],
		["its result behind a bracket in the envelope address", [result("dkim=none", odd[3][1])]],
		["its result behind a bracket in the greeting", [greeting(odd[3][1], "dkim=none")]],
		[
			"a forwarder's failure behind a signing domain that looks like one",
			[
				result("dkim=none").replace(
					"spf=",
					"dkim=pass header.i=x arc=a b (c);d=e@evil.test; arc=pass (i=1 dmarc=fail); spf=",
				),
			],
		],
		[
			"its result in a bare envelope address",
			[result("dkim=none", `x;${forgedPass};y=z@evil.test`)],
		],
		[
			"its result in the signing domain",
			[
				result("dkim=none").replace(
					"spf=",
					`dkim=pass header.i=x;${forgedPass};y=z@evil.test; spf=`,
				),
			],
		],
		[
			"its result in a quoted signing domain",
			[result(`dkim=pass header.i="x";${forgedPass};y="z"@evil.test`)],
		],
	] as const)("counts a pass as unknown with %s", async (_label, lines) => {
		const mail = await read([delivery, ...lines]);
		expect(mail.auth).toEqual({ dmarc: "none", reason: "invalid-results" });
		expect(mail.facts).toEqual(plain);
	});

	it.each([
		["a quoted envelope address", result(forgedPass, '"news+a=b@example.test"')],
		["a last clause of another check", `${pass};\r\n       dara=pass header.i=@example.test`],
		[
			"a forwarder that saw a failure",
			pass.replace(
				"spf=",
				"arc=pass (i=1 spf=fail dmarc=fail fromdomain=other.test);\r\n       spf=",
			),
		],
	] as const)("reads a pass with %s", async (_label, line) => {
		expect((await read([delivery, line])).auth).toEqual(verified);
	});

	it("keeps the ambiguous sender of a failed message", async () => {
		const mail = await read([delivery, fail], { from: `${sender} (DYTEST)` });
		expect(mail.auth).toEqual({ dmarc: "none", reason: "ambiguous-from" });
	});

	it.each([
		["no delivery line", []],
		[
			"another server on top",
			["Received: from evil.test by mail.example.test with SMTP", delivery],
		],
		["another server's local hop on top", ["Received: by mail.example.test with local", delivery]],
		[
			"Gmail's name inside the greeting",
			["Received: from x by mx.google.com with y ([192.0.2.9]) by mail.example.test with SMTP"],
		],
		[
			"Gmail's name and a line separator inside the greeting",
			["Received: from x\r\n by mx.google.com with y\u2028 ([192.0.2.9])\r\n by mail.example.test"],
		],
		[
			"a server name that only starts like Gmail's",
			[delivery.replace("google.com", "google.com.test")],
		],
	] as const)("knows nothing about a message with %s", async (_label, headers) => {
		expect((await read([...headers, pass])).facts).toBeUndefined();
	});

	it("still reports a failure when the sender's greeting makes the delivery line unreadable", async () => {
		const mail = await read([delivery.replace("mail.example.test (", "x y ("), fail, pass]);
		expect(mail.auth).toEqual(failed);
		expect(mail.facts).toBeUndefined();
	});

	it("knows nothing about mail from another provider", async () => {
		const mail = await read([delivery, pass], { provider: "generic" });
		expect(mail.auth).toEqual({ dmarc: "none", reason: "unsupported-provider" });
		expect(mail.facts).toBeUndefined();
	});
});

describe("facts about a message that Gmail delivered", () => {
	it.each([
		["a list ID", ["List-Id: DYTEST <list.example.test>"], { listMail: true }],
		["an unsubscribe link", ["List-Unsubscribe: <https://example.test/u>"], { listMail: true }],
		["an automatic answer", ["Auto-Submitted: auto-replied (vacation)"], { bulkOrAutomatic: true }],
		["a person's answer", ["Auto-Submitted: no", "Precedence: first-class"], {}],
		["a no-reply answer address", ["Reply-To: do-not-reply@example.test"], { noReplySender: true }],
		["an answer address without a domain", ["Reply-To: noreply"], { noReplySender: true }],
	] as const)("reads %s", async (_label, headers, facts) => {
		expect((await read([delivery, pass, ...headers])).facts).toEqual({ ...plain, ...facts });
	});

	it.each(["Bulk", "list", "junk", "auto_reply"])("reads precedence %s as bulk", async (value) => {
		const mail = await read([delivery, pass, `Precedence: ${value}`]);
		expect(mail.facts).toEqual({ ...plain, bulkOrAutomatic: true });
	});

	it.each([
		"noreply@example.test",
		"never-reply@example.test",
		"noreplies@example.test",
		"DYTEST <news.no-reply@example.test>",
		"x@noreply.example.test",
		"Do not reply <news@example.test>",
		"MAILER-DAEMON@example.test",
	])("reads %s as a sender that takes no replies", async (from) => {
		expect((await read([delivery, pass], { from })).facts).toEqual({
			...plain,
			noReplySender: true,
		});
	});

	it.each([
		["the owner among others", `Other <other@example.test>, ${owner.toUpperCase()}`, true],
		["an alias of the owner", "dytest-owner+news@example.invalid", false],
		["a blind copy", `undisclosed-recipients:;\r\nBcc: ${owner}`, false],
		["a copy", `other@example.test\r\nCc: ${owner}`, false],
	] as const)("tells whether %s was addressed directly", async (_label, to, addressedToOwner) => {
		expect((await read([delivery, pass], { to })).facts).toEqual({ ...plain, addressedToOwner });
	});
});
