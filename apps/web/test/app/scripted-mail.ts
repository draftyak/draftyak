import type { ApiAiInstance, ApiDraftAsk, ApiDraftRun } from "@draftyak/client";
import type { Conversation } from "@draftyak/protocol/entities/conversation";
import type { Draft, DraftRevision } from "@draftyak/protocol/entities/draft";
import type { Message } from "@draftyak/protocol/entities/message";
import type { DraftSaveRequest, MessageBody } from "@draftyak/protocol/inbox-api";
import type { ProviderCalls } from "../../src/features/ai-routing/provider-port.ts";

export const id = (value: number): string => String(value).padStart(26, "0");

/** What a hub answers to one call: a value, or undefined for a call that it doesn't know. */
export interface ScriptedMail {
	answer(request: Request): Promise<unknown>;
	/** Someone else saves the next revision of the conversation's reply. */
	writeDraft(conversation: number, body: string): void;
	/** The run at work saves its suggestion as the next revision and ends. */
	finishRun(body: string): void;
	/** The run at work ends without a suggestion. */
	failRun(reason: NonNullable<ApiDraftRun["reason"]>): void;
}

interface Reply {
	draft: Draft;
	revision: DraftRevision;
}

const text = (value: string) => ({ untrusted: true, text: value }) as const;
const OWNER: DraftRevision["author"] = { kind: "owner", id: id(800) };
const AGENT: DraftRevision["author"] = { kind: "agent", id: id(800) };

function conversation(value: number, account: number): Conversation {
	return {
		channel: "email",
		id: id(value),
		accountId: id(account),
		workspaceId: null,
		assigneeUserId: null,
		archived: false,
		read: true,
		lastMessageAt: value * 1000,
		threadId: `thread-${value}`,
		subject: text(`Subject ${value}`),
		labelIds: [],
	} as Conversation;
}

/** Conversation 11 has the messages 111 and 112, and so on. */
function message(value: number, account: number): Message {
	return {
		channel: "email",
		id: id(value),
		accountId: id(account),
		conversationId: id(Math.floor(value / 10)),
		direction: "inbound",
		sentAt: value * 1000,
		provenance: { via: "plugin", sourceId: id(801), receivedAt: 0 },
		providerRef: { messageId: `message-${value}`, threadId: "thread" },
		from: [{ address: text(`sender${value}@example.test`), name: null }],
		replyTo: [],
		to: [],
		cc: [],
		bcc: [],
		subject: text(`Subject ${value}`),
		snippet: text("DYTEST snippet"),
		labelIds: [],
		dmarc: "none",
		attachments: [],
	} as Message;
}

function messageBody(value: number, account: number): MessageBody {
	return {
		messageId: id(value),
		conversationId: id(Math.floor(value / 10)),
		accountId: id(account),
		body: {
			text: `Body of message ${value}`,
			removals: { hidden: 0, invisible: 0, quoted: 0, truncated: 0, uris: 0 },
			links: [],
			suspectedInstructions: false,
		},
		bodyRefusal: null,
		attachments: [],
	};
}

function reply(
	value: number,
	account: number,
	rev: number,
	body: string,
	author: DraftRevision["author"],
): Reply {
	const draftId = id(400 + value);
	return {
		draft: {
			id: draftId,
			accountId: id(account),
			conversationId: id(value),
			rev,
			state: "open",
			createdAt: 1000,
			updatedAt: 1000 + rev,
		},
		revision: {
			draftId,
			rev,
			author,
			content: {
				channel: "email",
				to: [`sender${value}2@example.test`],
				cc: [],
				bcc: [],
				subject: `Re: Subject ${value}`,
				body,
				attachments: [],
			},
			contentSha256: "a".repeat(64),
			flags: [],
			createdAt: 1000 + rev,
		},
	} as Reply;
}

const PROVIDER: ApiAiInstance = {
	id: id(802),
	name: "DYTEST provider",
	pluginId: "ai-chat-completions",
	profile: "dytest-profile",
	endpoint: "http://127.0.0.1:11434/v1",
	model: "dytest-model",
	destination: "local",
	training: "no-train",
	state: "enabled",
	configurationRevision: 1,
};

function startedRun(value: number, draft: Draft, instanceId: string): ApiDraftRun {
	return {
		id: id(value),
		draftId: draft.id,
		accountId: draft.accountId,
		instanceId,
		state: "RUNNING",
		reason: null,
		destination: "local",
		model: "dytest-model",
		tokens: null,
		draftRev: null,
		ownerNotes: null,
		questions: [],
		omittedMessages: null,
		truncatedCharacters: null,
		retryAt: null,
		startedAt: 3000,
		finishedAt: null,
	};
}

/**
 * Account 1 has the conversations 11 and 12, account 2 has 21. Each has two messages and a reply.
 * With `providers` this hub also says which one an account uses.
 */
export function scriptedMail(
	providers?: Pick<ProviderCalls, "getAccountRouting" | "listAiInstances">,
): ScriptedMail {
	const accountOf = new Map([
		[11, 1],
		[12, 1],
		[21, 2],
	]);
	const replies = new Map(
		[...accountOf].map(([value, account]) => [
			value,
			reply(value, account, 1, `Reply ${value}`, AGENT),
		]),
	);
	/** Of each reply, oldest first. */
	const revisions = new Map(
		[...replies.values()].map(({ draft, revision }) => [draft.id, [revision]]),
	);
	/** One at a time is enough here. The ids count up from 901. */
	let run: ApiDraftRun | undefined;

	function write(value: number, body: string, author: DraftRevision["author"]): number {
		const before = replies.get(value);
		const account = accountOf.get(value);
		if (before === undefined || account === undefined) throw new Error("DYTEST unknown reply");
		const next = reply(value, account, before.draft.rev + 1, body, author);
		replies.set(value, next);
		revisions.get(next.draft.id)?.push(next.revision);
		return next.draft.rev;
	}

	function finishRun(body: string): void {
		if (run?.state !== "RUNNING") throw new Error("DYTEST no run at work");
		run = {
			...run,
			state: "SUCCEEDED",
			tokens: { input: 1200, output: 80 },
			draftRev: write(Number(run.draftId) - 400, body, { kind: "ai", id: run.id }),
			ownerNotes: "DYTEST check the date",
			questions: ["DYTEST Is Friday right?"],
			omittedMessages: 0,
			truncatedCharacters: 0,
			finishedAt: 4000,
		};
	}

	function failRun(reason: NonNullable<ApiDraftRun["reason"]>): void {
		if (run?.state !== "RUNNING") throw new Error("DYTEST no run at work");
		run = { ...run, state: "FAILED", reason, finishedAt: 4000 };
	}

	async function answerRun(request: Request, path: string): Promise<unknown> {
		const reads = request.method === "GET";
		if (path === "" && !reads) {
			const { draftId, expectedRev, routingRevision } = (await request.json()) as ApiDraftAsk;
			const draft = replies.get(Number(draftId) - 400)?.draft;
			if (draft === undefined) return undefined;
			// A run for another reply holds this one up too, but the hub names only one for this reply.
			if (run?.state === "RUNNING")
				return { outcome: "busy", refusal: null, run: run.draftId === draft.id ? run : null };
			if (draft.rev !== expectedRev) return { outcome: "conflict", refusal: null, run: null };
			const routing = await providers?.getAccountRouting(draft.accountId);
			if (routing && routingRevision !== null && routingRevision !== routing.revision)
				return { outcome: "refused", refusal: "CHOICE_CHANGED", run: null };
			const next = run === undefined ? 901 : Number(run.id) + 1;
			run = startedRun(next, draft, routing?.providerId ?? PROVIDER.id);
			return { outcome: "started", refusal: null, run };
		}
		if (run === undefined || path !== (reads ? `/${run.id}` : `/${run.id}/stop`)) return undefined;
		if (!reads && run.state === "RUNNING")
			run = { ...run, state: "CANCELLED", reason: "CANCELLED", finishedAt: 4000 };
		return run;
	}

	async function answer(request: Request): Promise<unknown> {
		const { pathname, searchParams } = new URL(request.url);
		const runs = "/api/v1/draft-runs";
		if (pathname.startsWith(runs)) return answerRun(request, pathname.slice(runs.length));
		if (pathname === "/api/v1/ai/instances")
			return { instances: [PROVIDER, ...((await providers?.listAiInstances())?.instances ?? [])] };
		const [, routed] = /^\/api\/v1\/ai\/accounts\/(\d+)\/routing$/.exec(pathname) ?? [];
		if (routed !== undefined) return providers?.getAccountRouting(routed);
		const [, kind, part, rest = ""] =
			/^\/api\/v1\/(conversations|messages|drafts|outbox)(?:\/(\d+))?(\/\w+)?$/.exec(pathname) ??
			[];
		const value = Number(part);
		const reads = request.method === "GET";
		const account = Number(searchParams.get("accountId"));
		if (kind === "outbox" && reads) return { accountId: id(account), items: [], nextBefore: null };
		if (kind === "conversations" && reads && rest === "") {
			const rows = [...accountOf].filter(([, owner]) => owner === account).toReversed();
			return {
				accountId: id(account),
				conversations: rows.map(([row]) => conversation(row, account)),
				nextBefore: null,
			};
		}
		if (kind === "conversations" && reads && rest === "/messages") {
			const owner = accountOf.get(value) ?? 0;
			const rows = [value * 10 + 2, value * 10 + 1];
			return {
				conversationId: id(value),
				messages: rows.map((row) => message(row, owner)),
				nextBefore: null,
			};
		}
		if (kind === "messages" && reads && rest === "/body")
			return messageBody(value, accountOf.get(Math.floor(value / 10)) ?? 0);
		if (kind !== "drafts") return undefined;
		if (reads && part === undefined) {
			const conversationId = searchParams.get("conversationId");
			const found = replies.get(Number(conversationId));
			return { conversationId, drafts: found === undefined ? [] : [found.draft] };
		}
		const found = replies.get(value - 400);
		if (found === undefined) return undefined;
		if (reads && rest === "") return found;
		if (reads && rest === "/revisions") {
			const after = Number(searchParams.get("afterRev"));
			return {
				draftId: found.draft.id,
				revisions: revisions.get(found.draft.id)?.filter(({ rev }) => rev > after),
				nextAfterRev: null,
			};
		}
		if (request.method !== "POST" || rest !== "/revisions") return undefined;
		const { expectedRev, content } = (await request.json()) as DraftSaveRequest;
		if (expectedRev !== found.draft.rev) return { outcome: "conflict", current: found };
		write(value - 400, content.body, OWNER);
		return { outcome: "saved", current: replies.get(value - 400) };
	}

	return {
		answer,
		writeDraft: (value, body) => void write(value, body, AGENT),
		finishRun,
		failRun,
	};
}
