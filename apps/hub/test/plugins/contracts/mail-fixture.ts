import { createFake } from "@draftyak/fakes";
import type { ChannelContractFixture } from "@draftyak/plugin-testkit";
import { newId } from "../../../src/kernel/ids.ts";
import { pluginRecorder } from "./recorder.ts";

/** The account that the mail example serves. */
export const MAIL_ACCOUNT = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

interface Mail {
	readonly id: string;
	readonly threadId: string;
	readonly at: number;
	readonly raw: string;
	labelIds: string[];
}

const rfc822 = (name: string): string =>
	[
		`Message-ID: <${name}@dytest.example>`,
		"From: DYTEST Peer <peer@dytest.example>",
		"To: me@dytest.example",
		`Subject: DYTEST ${name}`,
		"",
		`DYTEST text of ${name}`,
		"",
	].join("\r\n");
const mail = (name: string, at: number, labelIds: string[] = ["INBOX", "UNREAD"]): Mail => ({
	id: `m-${name}`,
	threadId: `t-${name}`,
	at,
	raw: rfc822(name),
	labelIds,
});
const change = ({ id, threadId, at, raw, labelIds }: Mail) =>
	({
		kind: "email.message",
		providerId: id,
		threadId,
		internalDate: at,
		labelIds: [...labelIds],
		sizeBytes: raw.length,
	}) as const;
const base64 = (text: string): string => Buffer.from(text).toString("base64url");
const withBody = (row: Mail) => ({ ...change(row), raw: { base64: base64(row.raw) } });

const BOUNDARY = "DYTEST_boundary_0001";
const approved = mail("approved", 1_800_000_400_000, ["SENT"]);

/** A Gmail mailbox with three mails, as far as the example channel and the hub ask for it. */
function gmail() {
	const mails = [
		mail("first", 1_800_000_000_000),
		mail("second", 1_800_000_100_000),
		mail("third", 1_800_000_200_000),
	];
	const history: { id: number; messagesAdded: { message: { id: string } }[] }[] = [];
	let historyId = 1_000;
	let forgotten = 0;
	const receive = (row: Mail): void => {
		mails.push(row);
		history.push({ id: ++historyId, messagesAdded: [{ message: { id: row.id } }] });
	};
	const missing = (): Response => Response.json({ error: { code: 404 } }, { status: 404 });
	const search = (q: string): Mail[] => {
		const [, id] = /^rfc822msgid:(.+)$/.exec(q) ?? [];
		if (id) return mails.filter(({ raw }) => raw.startsWith(`Message-ID: <${id}>`));
		const [, seconds] = /after:([0-9]+)$/.exec(q) ?? [];
		return mails.filter(({ at }) => at / 1000 > Number(seconds)).reverse();
	};
	const resource = (row: Mail, format: string | null) => ({
		id: row.id,
		threadId: row.threadId,
		labelIds: row.labelIds,
		historyId: String(historyId),
		internalDate: String(row.at),
		sizeEstimate: row.raw.length,
		...(format === "raw" ? { raw: base64(row.raw) } : {}),
		...(format === "metadata"
			? {
					payload: {
						headers: [
							{
								name: "Message-ID",
								value: row.raw.slice("Message-ID: ".length, row.raw.indexOf("\r")),
							},
						],
					},
				}
			: {}),
	});
	const answer = async (request: Request): Promise<Response> => {
		const { pathname, searchParams } = new URL(request.url);
		const path = pathname.replace("/gmail/v1/users/me/", "");
		if (request.method === "POST" && path === "messages/batchModify") {
			const { ids, addLabelIds, removeLabelIds } = (await request.json()) as {
				ids: string[];
				addLabelIds?: string[];
				removeLabelIds?: string[];
			};
			for (const row of mails)
				if (ids.includes(row.id))
					row.labelIds = [
						...row.labelIds.filter((label) => !removeLabelIds?.includes(label)),
						...(addLabelIds ?? []),
					];
			return new Response(null, { status: 204 });
		}
		if (request.method === "POST" && pathname === "/upload/gmail/v1/users/me/messages/send") {
			const [, , part = ""] = (await request.text()).split(`--${BOUNDARY}`);
			const raw = part.slice(part.indexOf("\r\n\r\n") + 4, -2);
			const row = { ...approved, raw };
			receive(row);
			return Response.json({ id: row.id, threadId: row.threadId, labelIds: row.labelIds });
		}
		if (request.method !== "GET") return missing();
		if (path === "profile")
			return Response.json({ emailAddress: "me@dytest.example", historyId: String(historyId) });
		if (path === "history") {
			const start = Number(searchParams.get("startHistoryId"));
			if (start <= forgotten) return missing();
			return Response.json({
				history: history.filter(({ id }) => id > start),
				historyId: String(historyId),
			});
		}
		if (path === "messages") {
			const found = search(searchParams.get("q") ?? "");
			const from = Number(searchParams.get("pageToken")?.slice(1) ?? 0);
			const to = from + Number(searchParams.get("maxResults"));
			return Response.json({
				messages: found.slice(from, to).map(({ id, threadId }) => ({ id, threadId })),
				...(to < found.length ? { nextPageToken: `p${to}` } : {}),
			});
		}
		const row = mails.find(({ id }) => path === `messages/${id}`);
		return row ? Response.json(resource(row, searchParams.get("format"))) : missing();
	};
	return {
		fake: createFake(
			{ fetch: answer },
			{ host: "gmail.googleapis.com", recorder: pluginRecorder() },
		),
		mails,
		receive,
		expire: () => {
			forgotten = historyId;
		},
	};
}

export function mailFixture(): ChannelContractFixture {
	const { fake, mails, receive, expire } = gmail();
	const [first, second, third] = mails as [Mail, Mail, Mail];
	const fourth = mail("fourth", 1_800_000_300_000);
	const messages = [{ kind: "email", providerId: first.id }] as const;
	const labels = (): string[] => [...first.labelIds];
	return {
		upstreams: [fake],
		account: { id: MAIL_ACCOUNT, mode: "full" },
		sync: {
			since: 1_799_999_999_000,
			initial: [change(third), change(second), change(first)],
			addDelta() {
				receive(fourth);
				return [change(fourth)];
			},
			resync: () => [change(fourth), change(third), change(second), change(first)],
			expireCursor: expire,
		},
		body: { message: { kind: "email", providerId: second.id }, expected: withBody(second) },
		send: {
			rendered: {
				outboxId: newId(),
				method: "POST",
				url: "https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=multipart",
				headers: [["content-type", `multipart/related; boundary="${BOUNDARY}"`]],
				body: Buffer.from(
					[
						`--${BOUNDARY}`,
						"Content-Type: application/json; charset=UTF-8",
						"",
						"{}",
						`--${BOUNDARY}`,
						"Content-Type: message/rfc822",
						"",
						approved.raw,
						`--${BOUNDARY}--`,
						"",
					].join("\r\n"),
				),
			},
			expectedMessage: { kind: "email", providerId: approved.id },
			reconcile: {
				arguments: {
					attemptAt: 1_800_000_350_000,
					target: { kind: "email", rfc822MessageId: "<approved@dytest.example>" },
				},
				expected: { candidates: [withBody(approved)], complete: true },
			},
		},
		mutations: [
			{ arguments: { op: "archive", messages }, observe: labels, expected: ["UNREAD"] },
			{ arguments: { op: "read", messages }, observe: labels, expected: [] },
			{
				arguments: { op: "label", messages, labelIds: ["Label_1"] },
				observe: labels,
				expected: ["Label_1"],
			},
		],
		errors: [
			{
				name: "channel_body_fetch",
				arguments: { message: { kind: "email", providerId: "m-missing" } },
				code: "NOT_FOUND",
			},
			{
				name: "channel_probe",
				arguments: {},
				code: "RATE_LIMITED",
				retryAfterMs: 1_000,
				prepare: () => fake.faults.add({ kind: "rate-limit", retryAfter: 1 }),
			},
		],
	};
}
