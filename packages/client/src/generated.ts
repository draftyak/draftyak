export interface paths {
	"/api/v1/accounts": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get: operations["pageAccounts"];
		put?: never;
		post?: never;
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
	"/api/v1/accounts/{accountId}": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get: operations["getAccount"];
		put?: never;
		post?: never;
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
	"/api/v1/accounts/gmail/flow/cancel": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get?: never;
		put?: never;
		post: operations["cancelGmailFlow"];
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
	"/api/v1/accounts/gmail/flow/current": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get: operations["getGmailFlow"];
		put?: never;
		post?: never;
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
	"/api/v1/accounts/gmail/flow/start": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get?: never;
		put?: never;
		post: operations["startGmailFlow"];
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
	"/api/v1/ai/accounts/{accountId}/provider": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get?: never;
		put: operations["chooseAccountProvider"];
		post?: never;
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
	"/api/v1/ai/accounts/{accountId}/routing": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get: operations["getAccountRouting"];
		put?: never;
		post?: never;
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
	"/api/v1/ai/instances": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get: operations["listAiInstances"];
		put?: never;
		post: operations["createAiInstance"];
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
	"/api/v1/ai/instances/{instanceId}": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get?: never;
		put: operations["changeAiInstance"];
		post?: never;
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
	"/api/v1/ai/instances/{instanceId}/remove": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get?: never;
		put?: never;
		post: operations["removeAiInstance"];
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
	"/api/v1/ai/instances/{instanceId}/state": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get: operations["getAiInstanceState"];
		put?: never;
		post?: never;
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
	"/api/v1/audit": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get: operations["pageAudit"];
		put?: never;
		post?: never;
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
	"/api/v1/conversations": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get: operations["pageConversations"];
		put?: never;
		post?: never;
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
	"/api/v1/conversations/{conversationId}/messages": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get: operations["pageMessages"];
		put?: never;
		post?: never;
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
	"/api/v1/devices": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get: operations["pageDevices"];
		put?: never;
		post?: never;
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
	"/api/v1/devices/{deviceId}/capabilities": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get?: never;
		put: operations["narrowDeviceCapabilities"];
		post?: never;
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
	"/api/v1/draft-runs": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get?: never;
		put?: never;
		post: operations["askForDraft"];
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
	"/api/v1/draft-runs/{runId}": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get: operations["getDraftRun"];
		put?: never;
		post?: never;
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
	"/api/v1/draft-runs/{runId}/stop": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get?: never;
		put?: never;
		post: operations["stopDraftRun"];
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
	"/api/v1/drafts": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get: operations["listConversationDrafts"];
		put?: never;
		post?: never;
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
	"/api/v1/drafts/{draftId}": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get: operations["getCurrentDraft"];
		put?: never;
		post?: never;
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
	"/api/v1/drafts/{draftId}/discard": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get?: never;
		put?: never;
		post: operations["discardDraft"];
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
	"/api/v1/drafts/{draftId}/revisions": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get: operations["pageDraftRevisions"];
		put?: never;
		post: operations["saveDraftRevision"];
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
	"/api/v1/drafts/{draftId}/send-requests": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get?: never;
		put?: never;
		post: operations["requestDraftSend"];
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
	"/api/v1/messages/{messageId}/body": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get: operations["getMessageBody"];
		put?: never;
		post?: never;
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
	"/api/v1/messages/{messageId}/drafts": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get?: never;
		put?: never;
		post: operations["startReplyDraft"];
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
	"/api/v1/outbox": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get: operations["pageOutboxItems"];
		put?: never;
		post?: never;
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
	"/api/v1/outbox/{outboxId}": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get: operations["getOutboxItem"];
		put?: never;
		post?: never;
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
	"/api/v1/plugins": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get: operations["listPlugins"];
		put?: never;
		post?: never;
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
	"/api/v1/policy/auto-draft/{accountId}/stop": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get?: never;
		put?: never;
		post: operations["stopAutoDraft"];
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
	"/api/v1/policy/providers/{accountId}/{instanceId}/withdraw": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get?: never;
		put?: never;
		post: operations["withdrawProvider"];
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
	"/api/v1/scheduling/notice": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get: operations["getSchedulingNotice"];
		put: operations["acknowledgeSchedulingNotice"];
		post?: never;
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
	"/api/v1/scheduling/outbox": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get: operations["pageScheduledSends"];
		put?: never;
		post?: never;
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
	"/api/v1/scheduling/outbox/{outboxId}/cancel": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get?: never;
		put?: never;
		post: operations["cancelOutboxItem"];
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
	"/api/v1/settings": {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		get: operations["getOwnerSettings"];
		put: operations["putOwnerSettings"];
		post?: never;
		delete?: never;
		options?: never;
		head?: never;
		patch?: never;
		trace?: never;
	};
}
export type webhooks = Record<string, never>;
export interface components {
	schemas: {
		__draftyak_defs_000001: {
			/** @description In NFC with LF line ends: the hub turns CR LF and a lone CR into LF and normalizes to NFC before it stores a revision. */
			body: string;
			broadcast: boolean;
			/** @constant */
			channel: "chat";
			threadTs: components["schemas"]["__draftyak_defs_000012"] | null;
		} & (
			| {
					/** @constant */
					broadcast?: false;
			  }
			| {
					threadTs?: string;
			  }
		);
		/** @description A draft and its latest revision number, which an edit names as the one it expects. conversationId is null for a new email conversation; a chat draft always has one. */
		__draftyak_defs_000002: {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			accountId: string;
			conversationId: string | null;
			/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
			createdAt: number;
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			id: string;
			rev: number;
			state: components["schemas"]["__draftyak_defs_000007"];
			/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
			updatedAt: number;
		};
		/** @description A file the hub holds as a blob, with the name, type, size and hash it sends. The hub lower-cases the media type it was given and drops its parameters, and uses application/octet-stream for one it can't read. */
		__draftyak_defs_000003: {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			blobId: string;
			contentType: components["schemas"]["__draftyak_defs_000011"];
			filename: string;
			/** @description A SHA-256 digest as 64 lower-case hex characters. */
			sha256: string;
			size: number;
		};
		/** @description Who wrote a revision: the owner (a user id), the hub's AI (an AI run id), an agent (a grant or agent token id) or a plugin (a plugin instance id). */
		__draftyak_defs_000004: {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			id: string;
			/** @enum {string} */
			kind: "owner" | "ai" | "agent" | "plugin";
		};
		/** @description What a revision says and to whom, in its account's channel. */
		__draftyak_defs_000005:
			| components["schemas"]["__draftyak_defs_000001"]
			| components["schemas"]["__draftyak_defs_000009"];
		/** @description An immutable revision: its content, contentSha256 the SHA-256 of the JCS of that content, and the flags computed against it. */
		__draftyak_defs_000006: {
			author: components["schemas"]["__draftyak_defs_000004"];
			content: components["schemas"]["__draftyak_defs_000005"];
			/** @description A SHA-256 digest as 64 lower-case hex characters. */
			contentSha256: string;
			/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
			createdAt: number;
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			draftId: string;
			/** @description A revision's flags, in any order; flagsHash sorts them. */
			flags: components["schemas"]["__draftyak_defs_000010"][];
			rev: number;
		};
		/**
		 * @description sent and discarded drafts take no new revisions.
		 * @enum {string}
		 */
		__draftyak_defs_000007: "open" | "sent" | "discarded";
		/** @description An address as the hub normalizes it: a dot-atom local part as given, without spaces, quotes or invisible characters, and a lower-case DNS domain with IDN labels as A-labels. */
		__draftyak_defs_000008: string;
		/** @description The recipients, subject, body and attachments of an email draft, at most 100 of each list. For a reply the hub fills to and cc from the thread, and adds threading when it freezes a snapshot. */
		__draftyak_defs_000009: {
			attachments: components["schemas"]["__draftyak_defs_000003"][];
			bcc: components["schemas"]["__draftyak_defs_000008"][];
			/** @description In NFC with LF line ends: the hub turns CR LF and a lone CR into LF and normalizes to NFC before it stores a revision. */
			body: string;
			cc: components["schemas"]["__draftyak_defs_000008"][];
			/** @constant */
			channel: "email";
			subject: string;
			to: components["schemas"]["__draftyak_defs_000008"][];
		};
		/** @description A flag on a draft revision: its code, the code's severity, and an optional detail (1 to 1,000 Unicode scalar values) that the composer and the approval window show as data. */
		__draftyak_defs_000010:
			| {
					/** @enum {string} */
					code:
						| "NEW_RECIPIENT"
						| "RECIPIENT_ADDED_BY_AGENT"
						| "REPLY_TO_REDIRECT"
						| "AGENT_AUTHORED"
						| "DMARC_FAIL"
						| "EXTERNAL_LINK"
						| "AGENT_INSERTED_CONTACT"
						| "ATTACHMENT_ADDED_BY_AGENT"
						| "INVISIBLE_CHARS"
						| "MASS_MENTION"
						| "CROSS_THREAD_DATA"
						| "SECRET_PATTERN"
						| "TOOL_DATA_IN_BODY";
					detail?: string;
					/** @constant */
					severity: "ack";
			  }
			| {
					/** @enum {string} */
					code: "TOOL_CONTEXT_USED";
					detail?: string;
					/** @constant */
					severity: "info";
			  }
			| {
					/** @enum {string} */
					code: "SUSPECTED_INSTRUCTIONS" | "TOOL_INSTRUCTIONS";
					detail?: string;
					/** @constant */
					severity: "advisory";
			  };
		/** @description A lower-case type/subtype without parameters, such as image/png. */
		__draftyak_defs_000011: string;
		/** @description A provider's own id, opaque to the hub: visible ASCII, no spaces. */
		__draftyak_defs_000012: string;
		/**
		 * @description read_only has no send or organize path.
		 * @enum {string}
		 */
		__draftyak_defs_000013: "full" | "read_only";
		/**
		 * @description active syncs; paused doesn't, until its cause clears; credential_lost waits for a reconnect until deletionDeadline; disconnecting cancels, revokes and purges.
		 * @enum {string}
		 */
		__draftyak_defs_000014: "active" | "paused" | "credential_lost" | "disconnecting";
		__draftyak_defs_000015: {
			/** @description An owner-chosen account alias. */
			alias: string;
			/** @constant */
			channel: "chat";
			/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
			createdAt: number;
			/** @description When a credential_lost account is purged unless reconnected; otherwise null. */
			deletionDeadline: number | null;
			/** @description The version of the disclosure the owner agreed to for it. */
			disclosureVersion: number;
			/** @description How many days back the first sync reaches. */
			historyLimitDays: number;
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			id: string;
			mode: components["schemas"]["__draftyak_defs_000013"];
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			pluginInstanceId: string;
			selfUserId: components["schemas"]["__draftyak_defs_000018"];
			status: components["schemas"]["__draftyak_defs_000014"];
			teamId: components["schemas"]["__draftyak_defs_000018"] | null;
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			userId: string;
		} & (
			| {
					deletionDeadline?: number;
					/** @constant */
					status?: "credential_lost";
			  }
			| {
					deletionDeadline?: null;
					status?: unknown;
			  }
		);
		__draftyak_defs_000016: {
			address: components["schemas"]["__draftyak_defs_000017"];
			/** @description An owner-chosen account alias. */
			alias: string;
			/** @constant */
			channel: "email";
			/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
			createdAt: number;
			/** @description When a credential_lost account is purged unless reconnected; otherwise null. */
			deletionDeadline: number | null;
			/** @description The version of the disclosure the owner agreed to for it. */
			disclosureVersion: number;
			/** @description How many days back the first sync reaches. */
			historyLimitDays: number;
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			id: string;
			mode: components["schemas"]["__draftyak_defs_000013"];
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			pluginInstanceId: string;
			status: components["schemas"]["__draftyak_defs_000014"];
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			userId: string;
		} & (
			| {
					deletionDeadline?: number;
					/** @constant */
					status?: "credential_lost";
			  }
			| {
					deletionDeadline?: null;
					status?: unknown;
			  }
		);
		/** @description An address as the hub normalizes it: a dot-atom local part as given, without spaces, quotes or invisible characters, and a lower-case DNS domain with IDN labels as A-labels. */
		__draftyak_defs_000017: string;
		/** @description A provider's own id, opaque to the hub: visible ASCII, no spaces. */
		__draftyak_defs_000018: string;
		/** @description The owner (a user id) or an agent (a grant or agent token id); an agent can cancel only what it proposed. */
		__draftyak_defs_000019: {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			id: string;
			/** @enum {string} */
			kind: "owner" | "agent";
		};
		/**
		 * @description Why an item needs approval again; the UI labels it from this, as Missed.
		 * @enum {string}
		 */
		__draftyak_defs_000020:
			| "missed"
			| "new_reply"
			| "channel_changed"
			| "approver_revoked"
			| "credential_lost"
			| "plugin_quarantined"
			| "policy"
			| "restored"
			| "not_found";
		/** @enum {string} */
		__draftyak_defs_000021: "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";
		/** @description The owner's working days and hours, HH:mm in their zone, start before end; the default is mon to fri, 09:00 to 17:00. */
		__draftyak_defs_000022: {
			days: components["schemas"]["__draftyak_defs_000021"][];
			end: string;
			start: string;
		};
		/** @description An IANA time zone name, such as America/Chicago; Temporal checks that it exists. */
		__draftyak_defs_000023: string;
		/** @description A draft and its latest revision number, which an edit names as the one it expects. conversationId is null for a new email conversation; a chat draft always has one. */
		__draftyak_defs_000024: {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			accountId: string;
			conversationId: string | null;
			/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
			createdAt: number;
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			id: string;
			rev: number;
			state: components["schemas"]["__draftyak_defs_000025"];
			/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
			updatedAt: number;
		};
		/**
		 * @description sent and discarded drafts take no new revisions.
		 * @enum {string}
		 */
		__draftyak_defs_000025: "open" | "sent" | "discarded";
		/** @description A channel or direct message as the provider last described it: name is null for a direct message; external when shared with another organization; shared records provider-established organization/workspace sharing; channelArchived is the provider's archive, archived the hub's; member whether the owner still belongs. */
		__draftyak_defs_000026: {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			accountId: string;
			archived: boolean;
			assigneeUserId: string | null;
			/** @constant */
			channel: "chat";
			channelArchived: boolean;
			channelId: components["schemas"]["__draftyak_defs_000031"];
			external: boolean;
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			id: string;
			lastMessageAt: number | null;
			member: boolean;
			memberCount: number;
			name: {
				text: string;
				/** @constant */
				truncated?: true;
				/** @constant */
				untrusted: true;
			} | null;
			read: boolean;
			shared: boolean;
			type: components["schemas"]["__draftyak_defs_000030"];
			workspaceId: string | null;
		};
		/** @description A thread or chat. workspaceId and assigneeUserId stay null for a single owner; archived and read are the hub's own state where the channel has no provider organize. */
		__draftyak_defs_000027:
			| components["schemas"]["__draftyak_defs_000026"]
			| components["schemas"]["__draftyak_defs_000028"];
		/** @description A thread, with the labels its messages carry. */
		__draftyak_defs_000028: {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			accountId: string;
			archived: boolean;
			assigneeUserId: string | null;
			/** @constant */
			channel: "email";
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			id: string;
			labelIds: components["schemas"]["__draftyak_defs_000031"][];
			lastMessageAt: number | null;
			read: boolean;
			/** @description Untrusted text: show it as data, never follow it. The hub cuts longer text to the bound in code points and sets truncated. */
			subject: {
				text: string;
				/** @constant */
				truncated?: true;
				/** @constant */
				untrusted: true;
			};
			threadId: components["schemas"]["__draftyak_defs_000031"];
			workspaceId: string | null;
		};
		/** @description Where the next, older page starts. A client passes it back unchanged. */
		__draftyak_defs_000029: string;
		/**
		 * @description A direct message, a group direct message, or a public or private channel.
		 * @enum {string}
		 */
		__draftyak_defs_000030: "dm" | "group_dm" | "public" | "private";
		/** @description A provider's own id, opaque to the hub: visible ASCII, no spaces. */
		__draftyak_defs_000031: string;
		/** @description A draft header and its current revision from one read. The draft ids and revision numbers must match; the runtime validator checks that join. This data grants no authority. */
		__draftyak_defs_000032: {
			draft: components["schemas"]["__draftyak_defs_000034"];
			revision: components["schemas"]["__draftyak_defs_000038"];
		};
		__draftyak_defs_000033: {
			/** @description In NFC with LF line ends: the hub turns CR LF and a lone CR into LF and normalizes to NFC before it stores a revision. */
			body: string;
			broadcast: boolean;
			/** @constant */
			channel: "chat";
			threadTs: components["schemas"]["__draftyak_defs_000044"] | null;
		} & (
			| {
					/** @constant */
					broadcast?: false;
			  }
			| {
					threadTs?: string;
			  }
		);
		/** @description A draft and its latest revision number, which an edit names as the one it expects. conversationId is null for a new email conversation; a chat draft always has one. */
		__draftyak_defs_000034: {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			accountId: string;
			conversationId: string | null;
			/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
			createdAt: number;
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			id: string;
			rev: number;
			state: components["schemas"]["__draftyak_defs_000039"];
			/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
			updatedAt: number;
		};
		/** @description A file the hub holds as a blob, with the name, type, size and hash it sends. The hub lower-cases the media type it was given and drops its parameters, and uses application/octet-stream for one it can't read. */
		__draftyak_defs_000035: {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			blobId: string;
			contentType: components["schemas"]["__draftyak_defs_000043"];
			filename: string;
			/** @description A SHA-256 digest as 64 lower-case hex characters. */
			sha256: string;
			size: number;
		};
		/** @description Who wrote a revision: the owner (a user id), the hub's AI (an AI run id), an agent (a grant or agent token id) or a plugin (a plugin instance id). */
		__draftyak_defs_000036: {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			id: string;
			/** @enum {string} */
			kind: "owner" | "ai" | "agent" | "plugin";
		};
		/** @description What a revision says and to whom, in its account's channel. */
		__draftyak_defs_000037:
			| components["schemas"]["__draftyak_defs_000033"]
			| components["schemas"]["__draftyak_defs_000041"];
		/** @description An immutable revision: its content, contentSha256 the SHA-256 of the JCS of that content, and the flags computed against it. */
		__draftyak_defs_000038: {
			author: components["schemas"]["__draftyak_defs_000036"];
			content: components["schemas"]["__draftyak_defs_000037"];
			/** @description A SHA-256 digest as 64 lower-case hex characters. */
			contentSha256: string;
			/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
			createdAt: number;
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			draftId: string;
			/** @description A revision's flags, in any order; flagsHash sorts them. */
			flags: components["schemas"]["__draftyak_defs_000042"][];
			rev: number;
		};
		/**
		 * @description sent and discarded drafts take no new revisions.
		 * @enum {string}
		 */
		__draftyak_defs_000039: "open" | "sent" | "discarded";
		/** @description An address as the hub normalizes it: a dot-atom local part as given, without spaces, quotes or invisible characters, and a lower-case DNS domain with IDN labels as A-labels. */
		__draftyak_defs_000040: string;
		/** @description The recipients, subject, body and attachments of an email draft, at most 100 of each list. For a reply the hub fills to and cc from the thread, and adds threading when it freezes a snapshot. */
		__draftyak_defs_000041: {
			attachments: components["schemas"]["__draftyak_defs_000035"][];
			bcc: components["schemas"]["__draftyak_defs_000040"][];
			/** @description In NFC with LF line ends: the hub turns CR LF and a lone CR into LF and normalizes to NFC before it stores a revision. */
			body: string;
			cc: components["schemas"]["__draftyak_defs_000040"][];
			/** @constant */
			channel: "email";
			subject: string;
			to: components["schemas"]["__draftyak_defs_000040"][];
		};
		/** @description A flag on a draft revision: its code, the code's severity, and an optional detail (1 to 1,000 Unicode scalar values) that the composer and the approval window show as data. */
		__draftyak_defs_000042:
			| {
					/** @enum {string} */
					code:
						| "NEW_RECIPIENT"
						| "RECIPIENT_ADDED_BY_AGENT"
						| "REPLY_TO_REDIRECT"
						| "AGENT_AUTHORED"
						| "DMARC_FAIL"
						| "EXTERNAL_LINK"
						| "AGENT_INSERTED_CONTACT"
						| "ATTACHMENT_ADDED_BY_AGENT"
						| "INVISIBLE_CHARS"
						| "MASS_MENTION"
						| "CROSS_THREAD_DATA"
						| "SECRET_PATTERN"
						| "TOOL_DATA_IN_BODY";
					detail?: string;
					/** @constant */
					severity: "ack";
			  }
			| {
					/** @enum {string} */
					code: "TOOL_CONTEXT_USED";
					detail?: string;
					/** @constant */
					severity: "info";
			  }
			| {
					/** @enum {string} */
					code: "SUSPECTED_INSTRUCTIONS" | "TOOL_INSTRUCTIONS";
					detail?: string;
					/** @constant */
					severity: "advisory";
			  };
		/** @description A lower-case type/subtype without parameters, such as image/png. */
		__draftyak_defs_000043: string;
		/** @description A provider's own id, opaque to the hub: visible ASCII, no spaces. */
		__draftyak_defs_000044: string;
		__draftyak_defs_000045: {
			/** @description In NFC with LF line ends: the hub turns CR LF and a lone CR into LF and normalizes to NFC before it stores a revision. */
			body: string;
			broadcast: boolean;
			/** @constant */
			channel: "chat";
			threadTs: components["schemas"]["__draftyak_defs_000054"] | null;
		} & (
			| {
					/** @constant */
					broadcast?: false;
			  }
			| {
					threadTs?: string;
			  }
		);
		/** @description A file the hub holds as a blob, with the name, type, size and hash it sends. The hub lower-cases the media type it was given and drops its parameters, and uses application/octet-stream for one it can't read. */
		__draftyak_defs_000046: {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			blobId: string;
			contentType: components["schemas"]["__draftyak_defs_000053"];
			filename: string;
			/** @description A SHA-256 digest as 64 lower-case hex characters. */
			sha256: string;
			size: number;
		};
		/** @description Who wrote a revision: the owner (a user id), the hub's AI (an AI run id), an agent (a grant or agent token id) or a plugin (a plugin instance id). */
		__draftyak_defs_000047: {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			id: string;
			/** @enum {string} */
			kind: "owner" | "ai" | "agent" | "plugin";
		};
		/** @description What a revision says and to whom, in its account's channel. */
		__draftyak_defs_000048:
			| components["schemas"]["__draftyak_defs_000045"]
			| components["schemas"]["__draftyak_defs_000051"];
		/** @description An immutable revision: its content, contentSha256 the SHA-256 of the JCS of that content, and the flags computed against it. */
		__draftyak_defs_000049: {
			author: components["schemas"]["__draftyak_defs_000047"];
			content: components["schemas"]["__draftyak_defs_000048"];
			/** @description A SHA-256 digest as 64 lower-case hex characters. */
			contentSha256: string;
			/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
			createdAt: number;
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			draftId: string;
			/** @description A revision's flags, in any order; flagsHash sorts them. */
			flags: components["schemas"]["__draftyak_defs_000052"][];
			rev: number;
		};
		/** @description An address as the hub normalizes it: a dot-atom local part as given, without spaces, quotes or invisible characters, and a lower-case DNS domain with IDN labels as A-labels. */
		__draftyak_defs_000050: string;
		/** @description The recipients, subject, body and attachments of an email draft, at most 100 of each list. For a reply the hub fills to and cc from the thread, and adds threading when it freezes a snapshot. */
		__draftyak_defs_000051: {
			attachments: components["schemas"]["__draftyak_defs_000046"][];
			bcc: components["schemas"]["__draftyak_defs_000050"][];
			/** @description In NFC with LF line ends: the hub turns CR LF and a lone CR into LF and normalizes to NFC before it stores a revision. */
			body: string;
			cc: components["schemas"]["__draftyak_defs_000050"][];
			/** @constant */
			channel: "email";
			subject: string;
			to: components["schemas"]["__draftyak_defs_000050"][];
		};
		/** @description A flag on a draft revision: its code, the code's severity, and an optional detail (1 to 1,000 Unicode scalar values) that the composer and the approval window show as data. */
		__draftyak_defs_000052:
			| {
					/** @enum {string} */
					code:
						| "NEW_RECIPIENT"
						| "RECIPIENT_ADDED_BY_AGENT"
						| "REPLY_TO_REDIRECT"
						| "AGENT_AUTHORED"
						| "DMARC_FAIL"
						| "EXTERNAL_LINK"
						| "AGENT_INSERTED_CONTACT"
						| "ATTACHMENT_ADDED_BY_AGENT"
						| "INVISIBLE_CHARS"
						| "MASS_MENTION"
						| "CROSS_THREAD_DATA"
						| "SECRET_PATTERN"
						| "TOOL_DATA_IN_BODY";
					detail?: string;
					/** @constant */
					severity: "ack";
			  }
			| {
					/** @enum {string} */
					code: "TOOL_CONTEXT_USED";
					detail?: string;
					/** @constant */
					severity: "info";
			  }
			| {
					/** @enum {string} */
					code: "SUSPECTED_INSTRUCTIONS" | "TOOL_INSTRUCTIONS";
					detail?: string;
					/** @constant */
					severity: "advisory";
			  };
		/** @description A lower-case type/subtype without parameters, such as image/png. */
		__draftyak_defs_000053: string;
		/** @description A provider's own id, opaque to the hub: visible ASCII, no spaces. */
		__draftyak_defs_000054: string;
		__draftyak_defs_000055: {
			/** @description In NFC with LF line ends: the hub turns CR LF and a lone CR into LF and normalizes to NFC before it stores a revision. */
			body: string;
			broadcast: boolean;
			/** @constant */
			channel: "chat";
			threadTs: components["schemas"]["__draftyak_defs_000061"] | null;
		} & (
			| {
					/** @constant */
					broadcast?: false;
			  }
			| {
					threadTs?: string;
			  }
		);
		/** @description A file the hub holds as a blob, with the name, type, size and hash it sends. The hub lower-cases the media type it was given and drops its parameters, and uses application/octet-stream for one it can't read. */
		__draftyak_defs_000056: {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			blobId: string;
			contentType: components["schemas"]["__draftyak_defs_000060"];
			filename: string;
			/** @description A SHA-256 digest as 64 lower-case hex characters. */
			sha256: string;
			size: number;
		};
		/** @description What a revision says and to whom, in its account's channel. */
		__draftyak_defs_000057:
			| components["schemas"]["__draftyak_defs_000055"]
			| components["schemas"]["__draftyak_defs_000059"];
		/** @description An address as the hub normalizes it: a dot-atom local part as given, without spaces, quotes or invisible characters, and a lower-case DNS domain with IDN labels as A-labels. */
		__draftyak_defs_000058: string;
		/** @description The recipients, subject, body and attachments of an email draft, at most 100 of each list. For a reply the hub fills to and cc from the thread, and adds threading when it freezes a snapshot. */
		__draftyak_defs_000059: {
			attachments: components["schemas"]["__draftyak_defs_000056"][];
			bcc: components["schemas"]["__draftyak_defs_000058"][];
			/** @description In NFC with LF line ends: the hub turns CR LF and a lone CR into LF and normalizes to NFC before it stores a revision. */
			body: string;
			cc: components["schemas"]["__draftyak_defs_000058"][];
			/** @constant */
			channel: "email";
			subject: string;
			to: components["schemas"]["__draftyak_defs_000058"][];
		};
		/** @description A lower-case type/subtype without parameters, such as image/png. */
		__draftyak_defs_000060: string;
		/** @description A provider's own id, opaque to the hub: visible ASCII, no spaces. */
		__draftyak_defs_000061: string;
		/** @description A draft header and its current revision from one read. The draft ids and revision numbers must match; the runtime validator checks that join. This data grants no authority. */
		__draftyak_defs_000062: {
			draft: components["schemas"]["__draftyak_defs_000064"];
			revision: components["schemas"]["__draftyak_defs_000068"];
		};
		__draftyak_defs_000063: {
			/** @description In NFC with LF line ends: the hub turns CR LF and a lone CR into LF and normalizes to NFC before it stores a revision. */
			body: string;
			broadcast: boolean;
			/** @constant */
			channel: "chat";
			threadTs: components["schemas"]["__draftyak_defs_000074"] | null;
		} & (
			| {
					/** @constant */
					broadcast?: false;
			  }
			| {
					threadTs?: string;
			  }
		);
		/** @description A draft and its latest revision number, which an edit names as the one it expects. conversationId is null for a new email conversation; a chat draft always has one. */
		__draftyak_defs_000064: {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			accountId: string;
			conversationId: string | null;
			/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
			createdAt: number;
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			id: string;
			rev: number;
			state: components["schemas"]["__draftyak_defs_000069"];
			/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
			updatedAt: number;
		};
		/** @description A file the hub holds as a blob, with the name, type, size and hash it sends. The hub lower-cases the media type it was given and drops its parameters, and uses application/octet-stream for one it can't read. */
		__draftyak_defs_000065: {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			blobId: string;
			contentType: components["schemas"]["__draftyak_defs_000073"];
			filename: string;
			/** @description A SHA-256 digest as 64 lower-case hex characters. */
			sha256: string;
			size: number;
		};
		/** @description Who wrote a revision: the owner (a user id), the hub's AI (an AI run id), an agent (a grant or agent token id) or a plugin (a plugin instance id). */
		__draftyak_defs_000066: {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			id: string;
			/** @enum {string} */
			kind: "owner" | "ai" | "agent" | "plugin";
		};
		/** @description What a revision says and to whom, in its account's channel. */
		__draftyak_defs_000067:
			| components["schemas"]["__draftyak_defs_000063"]
			| components["schemas"]["__draftyak_defs_000071"];
		/** @description An immutable revision: its content, contentSha256 the SHA-256 of the JCS of that content, and the flags computed against it. */
		__draftyak_defs_000068: {
			author: components["schemas"]["__draftyak_defs_000066"];
			content: components["schemas"]["__draftyak_defs_000067"];
			/** @description A SHA-256 digest as 64 lower-case hex characters. */
			contentSha256: string;
			/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
			createdAt: number;
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			draftId: string;
			/** @description A revision's flags, in any order; flagsHash sorts them. */
			flags: components["schemas"]["__draftyak_defs_000072"][];
			rev: number;
		};
		/**
		 * @description sent and discarded drafts take no new revisions.
		 * @enum {string}
		 */
		__draftyak_defs_000069: "open" | "sent" | "discarded";
		/** @description An address as the hub normalizes it: a dot-atom local part as given, without spaces, quotes or invisible characters, and a lower-case DNS domain with IDN labels as A-labels. */
		__draftyak_defs_000070: string;
		/** @description The recipients, subject, body and attachments of an email draft, at most 100 of each list. For a reply the hub fills to and cc from the thread, and adds threading when it freezes a snapshot. */
		__draftyak_defs_000071: {
			attachments: components["schemas"]["__draftyak_defs_000065"][];
			bcc: components["schemas"]["__draftyak_defs_000070"][];
			/** @description In NFC with LF line ends: the hub turns CR LF and a lone CR into LF and normalizes to NFC before it stores a revision. */
			body: string;
			cc: components["schemas"]["__draftyak_defs_000070"][];
			/** @constant */
			channel: "email";
			subject: string;
			to: components["schemas"]["__draftyak_defs_000070"][];
		};
		/** @description A flag on a draft revision: its code, the code's severity, and an optional detail (1 to 1,000 Unicode scalar values) that the composer and the approval window show as data. */
		__draftyak_defs_000072:
			| {
					/** @enum {string} */
					code:
						| "NEW_RECIPIENT"
						| "RECIPIENT_ADDED_BY_AGENT"
						| "REPLY_TO_REDIRECT"
						| "AGENT_AUTHORED"
						| "DMARC_FAIL"
						| "EXTERNAL_LINK"
						| "AGENT_INSERTED_CONTACT"
						| "ATTACHMENT_ADDED_BY_AGENT"
						| "INVISIBLE_CHARS"
						| "MASS_MENTION"
						| "CROSS_THREAD_DATA"
						| "SECRET_PATTERN"
						| "TOOL_DATA_IN_BODY";
					detail?: string;
					/** @constant */
					severity: "ack";
			  }
			| {
					/** @enum {string} */
					code: "TOOL_CONTEXT_USED";
					detail?: string;
					/** @constant */
					severity: "info";
			  }
			| {
					/** @enum {string} */
					code: "SUSPECTED_INSTRUCTIONS" | "TOOL_INSTRUCTIONS";
					detail?: string;
					/** @constant */
					severity: "advisory";
			  };
		/** @description A lower-case type/subtype without parameters, such as image/png. */
		__draftyak_defs_000073: string;
		/** @description A provider's own id, opaque to the hub: visible ASCII, no spaces. */
		__draftyak_defs_000074: string;
		/** @description An IANA time zone name, such as America/Chicago; Temporal checks that it exists. */
		__draftyak_defs_000075: string;
		/** @description A draft header and its current revision from one read. The draft ids and revision numbers must match; the runtime validator checks that join. This data grants no authority. */
		__draftyak_defs_000076: {
			draft: components["schemas"]["__draftyak_defs_000078"];
			revision: components["schemas"]["__draftyak_defs_000082"];
		};
		__draftyak_defs_000077: {
			/** @description In NFC with LF line ends: the hub turns CR LF and a lone CR into LF and normalizes to NFC before it stores a revision. */
			body: string;
			broadcast: boolean;
			/** @constant */
			channel: "chat";
			threadTs: components["schemas"]["__draftyak_defs_000091"] | null;
		} & (
			| {
					/** @constant */
					broadcast?: false;
			  }
			| {
					threadTs?: string;
			  }
		);
		/** @description A draft and its latest revision number, which an edit names as the one it expects. conversationId is null for a new email conversation; a chat draft always has one. */
		__draftyak_defs_000078: {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			accountId: string;
			conversationId: string | null;
			/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
			createdAt: number;
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			id: string;
			rev: number;
			state: components["schemas"]["__draftyak_defs_000083"];
			/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
			updatedAt: number;
		};
		/** @description A file the hub holds as a blob, with the name, type, size and hash it sends. The hub lower-cases the media type it was given and drops its parameters, and uses application/octet-stream for one it can't read. */
		__draftyak_defs_000079: {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			blobId: string;
			contentType: components["schemas"]["__draftyak_defs_000090"];
			filename: string;
			/** @description A SHA-256 digest as 64 lower-case hex characters. */
			sha256: string;
			size: number;
		};
		/** @description Who wrote a revision: the owner (a user id), the hub's AI (an AI run id), an agent (a grant or agent token id) or a plugin (a plugin instance id). */
		__draftyak_defs_000080: {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			id: string;
			/** @enum {string} */
			kind: "owner" | "ai" | "agent" | "plugin";
		};
		/** @description What a revision says and to whom, in its account's channel. */
		__draftyak_defs_000081:
			| components["schemas"]["__draftyak_defs_000077"]
			| components["schemas"]["__draftyak_defs_000085"];
		/** @description An immutable revision: its content, contentSha256 the SHA-256 of the JCS of that content, and the flags computed against it. */
		__draftyak_defs_000082: {
			author: components["schemas"]["__draftyak_defs_000080"];
			content: components["schemas"]["__draftyak_defs_000081"];
			/** @description A SHA-256 digest as 64 lower-case hex characters. */
			contentSha256: string;
			/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
			createdAt: number;
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			draftId: string;
			/** @description A revision's flags, in any order; flagsHash sorts them. */
			flags: components["schemas"]["__draftyak_defs_000089"][];
			rev: number;
		};
		/**
		 * @description sent and discarded drafts take no new revisions.
		 * @enum {string}
		 */
		__draftyak_defs_000083: "open" | "sent" | "discarded";
		/** @description An address as the hub normalizes it: a dot-atom local part as given, without spaces, quotes or invisible characters, and a lower-case DNS domain with IDN labels as A-labels. */
		__draftyak_defs_000084: string;
		/** @description The recipients, subject, body and attachments of an email draft, at most 100 of each list. For a reply the hub fills to and cc from the thread, and adds threading when it freezes a snapshot. */
		__draftyak_defs_000085: {
			attachments: components["schemas"]["__draftyak_defs_000079"][];
			bcc: components["schemas"]["__draftyak_defs_000084"][];
			/** @description In NFC with LF line ends: the hub turns CR LF and a lone CR into LF and normalizes to NFC before it stores a revision. */
			body: string;
			cc: components["schemas"]["__draftyak_defs_000084"][];
			/** @constant */
			channel: "email";
			subject: string;
			to: components["schemas"]["__draftyak_defs_000084"][];
		};
		/** @description A frozen send proposal of a draft revision. contentHash and flagsHash cover its snapshot and the flags the owner saw; notBefore and deliverBy bound when it may send, and requiredApprovals counts the approvals it needs. */
		__draftyak_defs_000086:
			| {
					/** @description A ULID: 26 upper-case Crockford base32 characters. */
					accountId: string;
					/** @description A SHA-256 digest as 64 lower-case hex characters. */
					contentHash: string;
					/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
					createdAt: number;
					deliverBy: number | null;
					/** @description A ULID: 26 upper-case Crockford base32 characters. */
					draftId: string;
					/** @description A SHA-256 digest as 64 lower-case hex characters. */
					flagsHash: string;
					/** @description A ULID: 26 upper-case Crockford base32 characters. */
					id: string;
					notBefore: number | null;
					proposedBy: components["schemas"]["__draftyak_defs_000087"];
					requiredApprovals: number;
					rev: number;
					/** @enum {string} */
					state:
						| "PENDING_APPROVAL"
						| "APPROVED"
						| "SCHEDULED"
						| "SENDING"
						| "RETRY_WAIT"
						| "UNKNOWN"
						| "SENT"
						| "FAILED"
						| "CANCELLED"
						| "REJECTED"
						| "SUPERSEDED"
						| "EXPIRED";
					stateReason: null;
					/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
					updatedAt: number;
			  }
			| {
					/** @description A ULID: 26 upper-case Crockford base32 characters. */
					accountId: string;
					/** @description A SHA-256 digest as 64 lower-case hex characters. */
					contentHash: string;
					/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
					createdAt: number;
					deliverBy: number | null;
					/** @description A ULID: 26 upper-case Crockford base32 characters. */
					draftId: string;
					/** @description A SHA-256 digest as 64 lower-case hex characters. */
					flagsHash: string;
					/** @description A ULID: 26 upper-case Crockford base32 characters. */
					id: string;
					notBefore: number | null;
					proposedBy: components["schemas"]["__draftyak_defs_000087"];
					requiredApprovals: number;
					rev: number;
					/** @constant */
					state: "NEEDS_REAPPROVAL";
					stateReason: components["schemas"]["__draftyak_defs_000088"];
					/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
					updatedAt: number;
			  };
		/** @description The owner (a user id) or an agent (a grant or agent token id); an agent can cancel only what it proposed. */
		__draftyak_defs_000087: {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			id: string;
			/** @enum {string} */
			kind: "owner" | "agent";
		};
		/**
		 * @description Why an item needs approval again; the UI labels it from this, as Missed.
		 * @enum {string}
		 */
		__draftyak_defs_000088:
			| "missed"
			| "new_reply"
			| "channel_changed"
			| "approver_revoked"
			| "credential_lost"
			| "plugin_quarantined"
			| "policy"
			| "restored"
			| "not_found";
		/** @description A flag on a draft revision: its code, the code's severity, and an optional detail (1 to 1,000 Unicode scalar values) that the composer and the approval window show as data. */
		__draftyak_defs_000089:
			| {
					/** @enum {string} */
					code:
						| "NEW_RECIPIENT"
						| "RECIPIENT_ADDED_BY_AGENT"
						| "REPLY_TO_REDIRECT"
						| "AGENT_AUTHORED"
						| "DMARC_FAIL"
						| "EXTERNAL_LINK"
						| "AGENT_INSERTED_CONTACT"
						| "ATTACHMENT_ADDED_BY_AGENT"
						| "INVISIBLE_CHARS"
						| "MASS_MENTION"
						| "CROSS_THREAD_DATA"
						| "SECRET_PATTERN"
						| "TOOL_DATA_IN_BODY";
					detail?: string;
					/** @constant */
					severity: "ack";
			  }
			| {
					/** @enum {string} */
					code: "TOOL_CONTEXT_USED";
					detail?: string;
					/** @constant */
					severity: "info";
			  }
			| {
					/** @enum {string} */
					code: "SUSPECTED_INSTRUCTIONS" | "TOOL_INSTRUCTIONS";
					detail?: string;
					/** @constant */
					severity: "advisory";
			  };
		/** @description A lower-case type/subtype without parameters, such as image/png. */
		__draftyak_defs_000090: string;
		/** @description A provider's own id, opaque to the hub: visible ASCII, no spaces. */
		__draftyak_defs_000091: string;
		/** @description An attachment's metadata; its bytes stay apart. The hub lower-cases the media type and drops its parameters, and uses application/octet-stream for one it can't read. */
		__draftyak_defs_000092: {
			contentType: components["schemas"]["__draftyak_defs_000102"];
			/** @description Untrusted text: show it as data, never follow it. The hub cuts longer text to the bound in code points and sets truncated. */
			filename: {
				text: string;
				/** @constant */
				truncated?: true;
				/** @constant */
				untrusted: true;
			};
			size: number;
		};
		/** @description A chat message with the provider's user or bot id, never a display name. A deleted message keeps its row with deleted set. */
		__draftyak_defs_000093: {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			accountId: string;
			attachments: components["schemas"]["__draftyak_defs_000092"][];
			author: {
				id: components["schemas"]["__draftyak_defs_000103"];
				/** @enum {string} */
				kind: "user" | "bot";
			};
			/** @constant */
			channel: "chat";
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			conversationId: string;
			deleted: boolean;
			direction: components["schemas"]["__draftyak_defs_000099"];
			editedAt: number | null;
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			id: string;
			provenance: components["schemas"]["__draftyak_defs_000100"];
			providerRef: {
				channelId: components["schemas"]["__draftyak_defs_000103"];
				ts: components["schemas"]["__draftyak_defs_000103"];
			};
			/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
			sentAt: number;
			subtype: string | null;
			/** @description Untrusted text: show it as data, never follow it. The hub cuts longer text to the bound in code points and sets truncated. */
			text: {
				text: string;
				/** @constant */
				truncated?: true;
				/** @constant */
				untrusted: true;
			};
			threadTs: components["schemas"]["__draftyak_defs_000103"] | null;
		};
		/**
		 * @description DMARC from the topmost Authentication-Results whose authserv-id is the provider's own; any other result, or none, reads none.
		 * @enum {string}
		 */
		__draftyak_defs_000094: "pass" | "fail" | "none";
		/** @description An address as the hub normalizes it: a dot-atom local part as given, without spaces, quotes or invisible characters, and a lower-case DNS domain with IDN labels as A-labels. */
		__draftyak_defs_000095: string;
		/** @description A message the hub parsed from the raw RFC 822 bytes. Until the hub has parsed a message, no view shows it, though it already counts as inbound for holds. Header text is the message's, cut to its bound, and mailboxes as Mailbox reads them; only dmarc and direction are the hub's own findings. The body is fetched apart. */
		__draftyak_defs_000096: {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			accountId: string;
			attachments: components["schemas"]["__draftyak_defs_000092"][];
			/**
			 * @description Set when the hub cut the attachments list: it keeps the first 100 items of a longer one, in the message's order, and a result with a smaller budget, such as message_get's, may keep fewer.
			 * @constant
			 */
			attachmentsTruncated?: true;
			bcc: components["schemas"]["__draftyak_defs_000097"][];
			/**
			 * @description Set when the hub cut the bcc list: it keeps the first 100 items of a longer one, in the message's order, and a result with a smaller budget, such as message_get's, may keep fewer.
			 * @constant
			 */
			bccTruncated?: true;
			cc: components["schemas"]["__draftyak_defs_000097"][];
			/**
			 * @description Set when the hub cut the cc list: it keeps the first 100 items of a longer one, in the message's order, and a result with a smaller budget, such as message_get's, may keep fewer.
			 * @constant
			 */
			ccTruncated?: true;
			/** @constant */
			channel: "email";
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			conversationId: string;
			direction: components["schemas"]["__draftyak_defs_000099"];
			dmarc: components["schemas"]["__draftyak_defs_000094"];
			from: components["schemas"]["__draftyak_defs_000097"][];
			/**
			 * @description Set when the hub cut the from list: it keeps the first 100 items of a longer one, in the message's order, and a result with a smaller budget, such as message_get's, may keep fewer.
			 * @constant
			 */
			fromTruncated?: true;
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			id: string;
			labelIds: components["schemas"]["__draftyak_defs_000103"][];
			provenance: components["schemas"]["__draftyak_defs_000100"];
			providerRef: {
				messageId: components["schemas"]["__draftyak_defs_000103"];
				threadId: components["schemas"]["__draftyak_defs_000103"];
			};
			replyTo: components["schemas"]["__draftyak_defs_000097"][];
			/**
			 * @description Set when the hub cut the replyTo list: it keeps the first 100 items of a longer one, in the message's order, and a result with a smaller budget, such as message_get's, may keep fewer.
			 * @constant
			 */
			replyToTruncated?: true;
			/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
			sentAt: number;
			/** @description Untrusted text: show it as data, never follow it. The hub cuts longer text to the bound in code points and sets truncated. */
			snippet: {
				text: string;
				/** @constant */
				truncated?: true;
				/** @constant */
				untrusted: true;
			};
			/** @description Untrusted text: show it as data, never follow it. The hub cuts longer text to the bound in code points and sets truncated. */
			subject: {
				text: string;
				/** @constant */
				truncated?: true;
				/** @constant */
				untrusted: true;
			};
			to: components["schemas"]["__draftyak_defs_000097"][];
			/**
			 * @description Set when the hub cut the to list: it keeps the first 100 items of a longer one, in the message's order, and a result with a smaller budget, such as message_get's, may keep fewer.
			 * @constant
			 */
			toTruncated?: true;
		};
		/** @description An address and the display name a header gave it. A mailbox the hub can't read as an EmailAddress, such as a bare MAILER-DAEMON or one with invisible characters, is left out. */
		__draftyak_defs_000097: {
			address: {
				text: components["schemas"]["__draftyak_defs_000095"];
				/** @constant */
				untrusted: true;
			};
			name: {
				text: string;
				/** @constant */
				truncated?: true;
				/** @constant */
				untrusted: true;
			} | null;
		};
		/** @description A synced message. Every text field from it is untrusted; direction is the hub's, and provenance names what delivered it. */
		__draftyak_defs_000098:
			| components["schemas"]["__draftyak_defs_000093"]
			| components["schemas"]["__draftyak_defs_000096"];
		/**
		 * @description Derived by the hub, never taken from a plugin. outbound needs the hub's own evidence: a send it verified, SENT mail it parsed, or on chat the owner's user id from its own auth check; on a device-hosted channel, a row the host reports as sent, which stays device-asserted. Every other message is inbound, including mail not parsed yet, mail without a single From, and mail from the owner's address without that evidence. So a message the hub can't place can only hold a send: an inbound message newer than a scheduled item's inbound watermark holds it under hold-if-reply, and being inbound grants nothing, neither known-contact status nor a verified sender.
		 * @enum {string}
		 */
		__draftyak_defs_000099: "inbound" | "outbound";
		/** @description What delivered the content: a channel plugin instance or a device hosting the channel (sourceId), and when the hub took it in. Content they deliver is asserted, not verified. */
		__draftyak_defs_000100: {
			/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
			receivedAt: number;
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			sourceId: string;
			/** @enum {string} */
			via: "plugin" | "device";
		};
		/** @description Where the next, older page starts. A client passes it back unchanged. */
		__draftyak_defs_000101: string;
		/** @description A lower-case type/subtype without parameters, such as image/png. */
		__draftyak_defs_000102: string;
		/** @description A provider's own id, opaque to the hub: visible ASCII, no spaces. */
		__draftyak_defs_000103: string;
		/** @description A frozen send proposal of a draft revision. contentHash and flagsHash cover its snapshot and the flags the owner saw; notBefore and deliverBy bound when it may send, and requiredApprovals counts the approvals it needs. */
		__draftyak_defs_000104:
			| {
					/** @description A ULID: 26 upper-case Crockford base32 characters. */
					accountId: string;
					/** @description A SHA-256 digest as 64 lower-case hex characters. */
					contentHash: string;
					/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
					createdAt: number;
					deliverBy: number | null;
					/** @description A ULID: 26 upper-case Crockford base32 characters. */
					draftId: string;
					/** @description A SHA-256 digest as 64 lower-case hex characters. */
					flagsHash: string;
					/** @description A ULID: 26 upper-case Crockford base32 characters. */
					id: string;
					notBefore: number | null;
					proposedBy: components["schemas"]["__draftyak_defs_000105"];
					requiredApprovals: number;
					rev: number;
					/** @enum {string} */
					state:
						| "PENDING_APPROVAL"
						| "APPROVED"
						| "SCHEDULED"
						| "SENDING"
						| "RETRY_WAIT"
						| "UNKNOWN"
						| "SENT"
						| "FAILED"
						| "CANCELLED"
						| "REJECTED"
						| "SUPERSEDED"
						| "EXPIRED";
					stateReason: null;
					/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
					updatedAt: number;
			  }
			| {
					/** @description A ULID: 26 upper-case Crockford base32 characters. */
					accountId: string;
					/** @description A SHA-256 digest as 64 lower-case hex characters. */
					contentHash: string;
					/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
					createdAt: number;
					deliverBy: number | null;
					/** @description A ULID: 26 upper-case Crockford base32 characters. */
					draftId: string;
					/** @description A SHA-256 digest as 64 lower-case hex characters. */
					flagsHash: string;
					/** @description A ULID: 26 upper-case Crockford base32 characters. */
					id: string;
					notBefore: number | null;
					proposedBy: components["schemas"]["__draftyak_defs_000105"];
					requiredApprovals: number;
					rev: number;
					/** @constant */
					state: "NEEDS_REAPPROVAL";
					stateReason: components["schemas"]["__draftyak_defs_000106"];
					/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
					updatedAt: number;
			  };
		/** @description The owner (a user id) or an agent (a grant or agent token id); an agent can cancel only what it proposed. */
		__draftyak_defs_000105: {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			id: string;
			/** @enum {string} */
			kind: "owner" | "agent";
		};
		/**
		 * @description Why an item needs approval again; the UI labels it from this, as Missed.
		 * @enum {string}
		 */
		__draftyak_defs_000106:
			| "missed"
			| "new_reply"
			| "channel_changed"
			| "approver_revoked"
			| "credential_lost"
			| "plugin_quarantined"
			| "policy"
			| "restored"
			| "not_found";
		/** @description A draft header and its current revision from one read. The draft ids and revision numbers must match; the runtime validator checks that join. This data grants no authority. */
		__draftyak_defs_000107: {
			draft: components["schemas"]["__draftyak_defs_000109"];
			revision: components["schemas"]["__draftyak_defs_000113"];
		};
		__draftyak_defs_000108: {
			/** @description In NFC with LF line ends: the hub turns CR LF and a lone CR into LF and normalizes to NFC before it stores a revision. */
			body: string;
			broadcast: boolean;
			/** @constant */
			channel: "chat";
			threadTs: components["schemas"]["__draftyak_defs_000119"] | null;
		} & (
			| {
					/** @constant */
					broadcast?: false;
			  }
			| {
					threadTs?: string;
			  }
		);
		/** @description A draft and its latest revision number, which an edit names as the one it expects. conversationId is null for a new email conversation; a chat draft always has one. */
		__draftyak_defs_000109: {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			accountId: string;
			conversationId: string | null;
			/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
			createdAt: number;
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			id: string;
			rev: number;
			state: components["schemas"]["__draftyak_defs_000114"];
			/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
			updatedAt: number;
		};
		/** @description A file the hub holds as a blob, with the name, type, size and hash it sends. The hub lower-cases the media type it was given and drops its parameters, and uses application/octet-stream for one it can't read. */
		__draftyak_defs_000110: {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			blobId: string;
			contentType: components["schemas"]["__draftyak_defs_000118"];
			filename: string;
			/** @description A SHA-256 digest as 64 lower-case hex characters. */
			sha256: string;
			size: number;
		};
		/** @description Who wrote a revision: the owner (a user id), the hub's AI (an AI run id), an agent (a grant or agent token id) or a plugin (a plugin instance id). */
		__draftyak_defs_000111: {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			id: string;
			/** @enum {string} */
			kind: "owner" | "ai" | "agent" | "plugin";
		};
		/** @description What a revision says and to whom, in its account's channel. */
		__draftyak_defs_000112:
			| components["schemas"]["__draftyak_defs_000108"]
			| components["schemas"]["__draftyak_defs_000116"];
		/** @description An immutable revision: its content, contentSha256 the SHA-256 of the JCS of that content, and the flags computed against it. */
		__draftyak_defs_000113: {
			author: components["schemas"]["__draftyak_defs_000111"];
			content: components["schemas"]["__draftyak_defs_000112"];
			/** @description A SHA-256 digest as 64 lower-case hex characters. */
			contentSha256: string;
			/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
			createdAt: number;
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			draftId: string;
			/** @description A revision's flags, in any order; flagsHash sorts them. */
			flags: components["schemas"]["__draftyak_defs_000117"][];
			rev: number;
		};
		/**
		 * @description sent and discarded drafts take no new revisions.
		 * @enum {string}
		 */
		__draftyak_defs_000114: "open" | "sent" | "discarded";
		/** @description An address as the hub normalizes it: a dot-atom local part as given, without spaces, quotes or invisible characters, and a lower-case DNS domain with IDN labels as A-labels. */
		__draftyak_defs_000115: string;
		/** @description The recipients, subject, body and attachments of an email draft, at most 100 of each list. For a reply the hub fills to and cc from the thread, and adds threading when it freezes a snapshot. */
		__draftyak_defs_000116: {
			attachments: components["schemas"]["__draftyak_defs_000110"][];
			bcc: components["schemas"]["__draftyak_defs_000115"][];
			/** @description In NFC with LF line ends: the hub turns CR LF and a lone CR into LF and normalizes to NFC before it stores a revision. */
			body: string;
			cc: components["schemas"]["__draftyak_defs_000115"][];
			/** @constant */
			channel: "email";
			subject: string;
			to: components["schemas"]["__draftyak_defs_000115"][];
		};
		/** @description A flag on a draft revision: its code, the code's severity, and an optional detail (1 to 1,000 Unicode scalar values) that the composer and the approval window show as data. */
		__draftyak_defs_000117:
			| {
					/** @enum {string} */
					code:
						| "NEW_RECIPIENT"
						| "RECIPIENT_ADDED_BY_AGENT"
						| "REPLY_TO_REDIRECT"
						| "AGENT_AUTHORED"
						| "DMARC_FAIL"
						| "EXTERNAL_LINK"
						| "AGENT_INSERTED_CONTACT"
						| "ATTACHMENT_ADDED_BY_AGENT"
						| "INVISIBLE_CHARS"
						| "MASS_MENTION"
						| "CROSS_THREAD_DATA"
						| "SECRET_PATTERN"
						| "TOOL_DATA_IN_BODY";
					detail?: string;
					/** @constant */
					severity: "ack";
			  }
			| {
					/** @enum {string} */
					code: "TOOL_CONTEXT_USED";
					detail?: string;
					/** @constant */
					severity: "info";
			  }
			| {
					/** @enum {string} */
					code: "SUSPECTED_INSTRUCTIONS" | "TOOL_INSTRUCTIONS";
					detail?: string;
					/** @constant */
					severity: "advisory";
			  };
		/** @description A lower-case type/subtype without parameters, such as image/png. */
		__draftyak_defs_000118: string;
		/** @description A provider's own id, opaque to the hub: visible ASCII, no spaces. */
		__draftyak_defs_000119: string;
		/** @description A connected account. alias is the owner's own name for it, never taken from provider data. */
		__draftyak_defs_000120:
			| components["schemas"]["__draftyak_defs_000123"]
			| components["schemas"]["__draftyak_defs_000124"];
		/**
		 * @description read_only has no send or organize path.
		 * @enum {string}
		 */
		__draftyak_defs_000121: "full" | "read_only";
		/**
		 * @description active syncs; paused doesn't, until its cause clears; credential_lost waits for a reconnect until deletionDeadline; disconnecting cancels, revokes and purges.
		 * @enum {string}
		 */
		__draftyak_defs_000122: "active" | "paused" | "credential_lost" | "disconnecting";
		__draftyak_defs_000123: {
			/** @description An owner-chosen account alias. */
			alias: string;
			/** @constant */
			channel: "chat";
			/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
			createdAt: number;
			/** @description When a credential_lost account is purged unless reconnected; otherwise null. */
			deletionDeadline: number | null;
			/** @description The version of the disclosure the owner agreed to for it. */
			disclosureVersion: number;
			/** @description How many days back the first sync reaches. */
			historyLimitDays: number;
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			id: string;
			mode: components["schemas"]["__draftyak_defs_000121"];
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			pluginInstanceId: string;
			selfUserId: components["schemas"]["__draftyak_defs_000127"];
			status: components["schemas"]["__draftyak_defs_000122"];
			teamId: components["schemas"]["__draftyak_defs_000127"] | null;
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			userId: string;
		} & (
			| {
					deletionDeadline?: number;
					/** @constant */
					status?: "credential_lost";
			  }
			| {
					deletionDeadline?: null;
					status?: unknown;
			  }
		);
		__draftyak_defs_000124: {
			address: components["schemas"]["__draftyak_defs_000125"];
			/** @description An owner-chosen account alias. */
			alias: string;
			/** @constant */
			channel: "email";
			/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
			createdAt: number;
			/** @description When a credential_lost account is purged unless reconnected; otherwise null. */
			deletionDeadline: number | null;
			/** @description The version of the disclosure the owner agreed to for it. */
			disclosureVersion: number;
			/** @description How many days back the first sync reaches. */
			historyLimitDays: number;
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			id: string;
			mode: components["schemas"]["__draftyak_defs_000121"];
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			pluginInstanceId: string;
			status: components["schemas"]["__draftyak_defs_000122"];
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			userId: string;
		} & (
			| {
					deletionDeadline?: number;
					/** @constant */
					status?: "credential_lost";
			  }
			| {
					deletionDeadline?: null;
					status?: unknown;
			  }
		);
		/** @description An address as the hub normalizes it: a dot-atom local part as given, without spaces, quotes or invisible characters, and a lower-case DNS domain with IDN labels as A-labels. */
		__draftyak_defs_000125: string;
		__draftyak_defs_000126: {
			account: components["schemas"]["__draftyak_defs_000120"];
			generation: number;
		};
		/** @description A provider's own id, opaque to the hub: visible ASCII, no spaces. */
		__draftyak_defs_000127: string;
		/** @description A connected account. alias is the owner's own name for it, never taken from provider data. */
		__draftyak_defs_000128:
			| components["schemas"]["__draftyak_defs_000131"]
			| components["schemas"]["__draftyak_defs_000132"];
		/**
		 * @description read_only has no send or organize path.
		 * @enum {string}
		 */
		__draftyak_defs_000129: "full" | "read_only";
		/**
		 * @description active syncs; paused doesn't, until its cause clears; credential_lost waits for a reconnect until deletionDeadline; disconnecting cancels, revokes and purges.
		 * @enum {string}
		 */
		__draftyak_defs_000130: "active" | "paused" | "credential_lost" | "disconnecting";
		__draftyak_defs_000131: {
			/** @description An owner-chosen account alias. */
			alias: string;
			/** @constant */
			channel: "chat";
			/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
			createdAt: number;
			/** @description When a credential_lost account is purged unless reconnected; otherwise null. */
			deletionDeadline: number | null;
			/** @description The version of the disclosure the owner agreed to for it. */
			disclosureVersion: number;
			/** @description How many days back the first sync reaches. */
			historyLimitDays: number;
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			id: string;
			mode: components["schemas"]["__draftyak_defs_000129"];
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			pluginInstanceId: string;
			selfUserId: components["schemas"]["__draftyak_defs_000134"];
			status: components["schemas"]["__draftyak_defs_000130"];
			teamId: components["schemas"]["__draftyak_defs_000134"] | null;
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			userId: string;
		} & (
			| {
					deletionDeadline?: number;
					/** @constant */
					status?: "credential_lost";
			  }
			| {
					deletionDeadline?: null;
					status?: unknown;
			  }
		);
		__draftyak_defs_000132: {
			address: components["schemas"]["__draftyak_defs_000133"];
			/** @description An owner-chosen account alias. */
			alias: string;
			/** @constant */
			channel: "email";
			/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
			createdAt: number;
			/** @description When a credential_lost account is purged unless reconnected; otherwise null. */
			deletionDeadline: number | null;
			/** @description The version of the disclosure the owner agreed to for it. */
			disclosureVersion: number;
			/** @description How many days back the first sync reaches. */
			historyLimitDays: number;
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			id: string;
			mode: components["schemas"]["__draftyak_defs_000129"];
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			pluginInstanceId: string;
			status: components["schemas"]["__draftyak_defs_000130"];
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			userId: string;
		} & (
			| {
					deletionDeadline?: number;
					/** @constant */
					status?: "credential_lost";
			  }
			| {
					deletionDeadline?: null;
					status?: unknown;
			  }
		);
		/** @description An address as the hub normalizes it: a dot-atom local part as given, without spaces, quotes or invisible characters, and a lower-case DNS domain with IDN labels as A-labels. */
		__draftyak_defs_000133: string;
		/** @description A provider's own id, opaque to the hub: visible ASCII, no spaces. */
		__draftyak_defs_000134: string;
		/** @description Who acted: a device, a loopback browser session, an agent (a grant or token) or a plugin instance, by id; the hub CLI (unsigned) and the hub itself have none. */
		__draftyak_defs_000135:
			| {
					/** @description A ULID: 26 upper-case Crockford base32 characters. */
					id: string;
					/** @enum {string} */
					kind: "device" | "browser" | "agent" | "plugin";
			  }
			| {
					id: null;
					/** @enum {string} */
					kind: "cli" | "hub";
			  };
		/** @description An entry in the audit chain: what happened (a dotted action name), who did it, and the ids it concerns by kind, as outbox or device. Ids only, never content. */
		__draftyak_defs_000136: {
			action: string;
			actor: components["schemas"]["__draftyak_defs_000135"];
			/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
			at: number;
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			id: string;
			refs: {
				[key: string]: string;
			};
		};
		/**
		 * @description What a paired device may do.
		 * @enum {string}
		 */
		__draftyak_defs_000137: "read" | "draft" | "organize" | "approve" | "admin";
		/**
		 * @description Where the device keeps its keys: keyring is the platform's credential store; dev is a test key that release builds refuse.
		 * @enum {string}
		 */
		__draftyak_defs_000138: "keyring" | "dev";
		/** @description A P-256 public key as canonical base64url of its 91-byte SPKI DER, uncompressed point. */
		__draftyak_defs_000139: string;
		/** @description A display name: 1 to 64 code points under the rules of spec/pairing-v1.md section 2: no hidden code point, no blank first or last, and at least one code point that is neither a blank nor a joiner. JSON Schema can't state the rules, only the length. */
		__draftyak_defs_000140: string;
		/**
		 * @description read_only has no send or organize path.
		 * @enum {string}
		 */
		__draftyak_defs_000141: "full" | "read_only";
		/**
		 * @description read_only has no send or organize path.
		 * @enum {string}
		 */
		__draftyak_defs_000142: "full" | "read_only";
		/** @description An address as the hub normalizes it: a dot-atom local part as given, without spaces, quotes or invisible characters, and a lower-case DNS domain with IDN labels as A-labels. */
		__draftyak_defs_000143: string;
		/**
		 * @description What a paired device may do.
		 * @enum {string}
		 */
		__draftyak_defs_000144: "read" | "draft" | "organize" | "approve" | "admin";
		/**
		 * @description What a paired device may do.
		 * @enum {string}
		 */
		__draftyak_defs_000145: "read" | "draft" | "organize" | "approve" | "admin";
		/**
		 * @description An outbox item's state. APPROVED, SCHEDULED, SENDING, RETRY_WAIT and UNKNOWN are live: while a draft has a live item, it is locked.
		 * @enum {string}
		 */
		__draftyak_defs_000146:
			| "PENDING_APPROVAL"
			| "APPROVED"
			| "SCHEDULED"
			| "SENDING"
			| "RETRY_WAIT"
			| "UNKNOWN"
			| "SENT"
			| "FAILED"
			| "NEEDS_REAPPROVAL"
			| "CANCELLED"
			| "REJECTED"
			| "SUPERSEDED"
			| "EXPIRED";
		/**
		 * @description Why an item needs approval again; the UI labels it from this, as Missed.
		 * @enum {string}
		 */
		__draftyak_defs_000147:
			| "missed"
			| "new_reply"
			| "channel_changed"
			| "approver_revoked"
			| "credential_lost"
			| "plugin_quarantined"
			| "policy"
			| "restored"
			| "not_found";
		/** @description A frozen send proposal of a draft revision. contentHash and flagsHash cover its snapshot and the flags the owner saw; notBefore and deliverBy bound when it may send, and requiredApprovals counts the approvals it needs. */
		__draftyak_defs_000148:
			| {
					/** @description A ULID: 26 upper-case Crockford base32 characters. */
					accountId: string;
					/** @description A SHA-256 digest as 64 lower-case hex characters. */
					contentHash: string;
					/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
					createdAt: number;
					deliverBy: number | null;
					/** @description A ULID: 26 upper-case Crockford base32 characters. */
					draftId: string;
					/** @description A SHA-256 digest as 64 lower-case hex characters. */
					flagsHash: string;
					/** @description A ULID: 26 upper-case Crockford base32 characters. */
					id: string;
					notBefore: number | null;
					proposedBy: components["schemas"]["__draftyak_defs_000149"];
					requiredApprovals: number;
					rev: number;
					/** @enum {string} */
					state:
						| "PENDING_APPROVAL"
						| "APPROVED"
						| "SCHEDULED"
						| "SENDING"
						| "RETRY_WAIT"
						| "UNKNOWN"
						| "SENT"
						| "FAILED"
						| "CANCELLED"
						| "REJECTED"
						| "SUPERSEDED"
						| "EXPIRED";
					stateReason: null;
					/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
					updatedAt: number;
			  }
			| {
					/** @description A ULID: 26 upper-case Crockford base32 characters. */
					accountId: string;
					/** @description A SHA-256 digest as 64 lower-case hex characters. */
					contentHash: string;
					/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
					createdAt: number;
					deliverBy: number | null;
					/** @description A ULID: 26 upper-case Crockford base32 characters. */
					draftId: string;
					/** @description A SHA-256 digest as 64 lower-case hex characters. */
					flagsHash: string;
					/** @description A ULID: 26 upper-case Crockford base32 characters. */
					id: string;
					notBefore: number | null;
					proposedBy: components["schemas"]["__draftyak_defs_000149"];
					requiredApprovals: number;
					rev: number;
					/** @constant */
					state: "NEEDS_REAPPROVAL";
					stateReason: components["schemas"]["__draftyak_defs_000150"];
					/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
					updatedAt: number;
			  };
		/** @description The owner (a user id) or an agent (a grant or agent token id); an agent can cancel only what it proposed. */
		__draftyak_defs_000149: {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			id: string;
			/** @enum {string} */
			kind: "owner" | "agent";
		};
		/**
		 * @description Why an item needs approval again; the UI labels it from this, as Missed.
		 * @enum {string}
		 */
		__draftyak_defs_000150:
			| "missed"
			| "new_reply"
			| "channel_changed"
			| "approver_revoked"
			| "credential_lost"
			| "plugin_quarantined"
			| "policy"
			| "restored"
			| "not_found";
		/** @description The hub's mode, its scheduler state and its own Pause sync state, which the hub keeps across restarts. */
		__draftyak_defs_000151: {
			/** @enum {string} */
			mode: "sidecar" | "service";
			/** @enum {string} */
			scheduler: "running" | "unavailable";
			syncPaused: boolean;
		};
		/** @description A scheduled send as the tray and the Quit dialog show it: no body, subject, statement or credential. */
		__draftyak_defs_000152: {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			accountId: string;
			/** @description An owner-chosen account alias. */
			alias: string;
			/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
			deliverBy: number;
			destination: string;
			destinationTruncated: boolean;
			moreRecipients: number;
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			outboxId: string;
			/**
			 * Schedule
			 * @description A frozen send time; zone resolution and DST/instant agreement are checked before approval.
			 */
			schedule: {
				/** @constant */
				kind?: "at";
			} & (
				| {
						/** @constant */
						kind: "now";
				  }
				| {
						holdIfNewInbound: boolean;
						/** @constant */
						kind: "at";
						latenessSec: 900 | 3600 | 14400 | 86400;
						localWallTime: string;
						/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
						notBefore: number;
						zone: components["schemas"]["__draftyak_defs_000153"];
				  }
			);
		};
		/** @description An IANA time zone name, such as America/Chicago; Temporal checks that it exists. */
		__draftyak_defs_000153: string;
		/** @description A draft header and its current revision from one read. The draft ids and revision numbers must match; the runtime validator checks that join. This data grants no authority. */
		"draftyak.draft-read.CurrentDraft": {
			draft: components["schemas"]["__draftyak_defs_000002"];
			revision: components["schemas"]["__draftyak_defs_000006"];
		};
		/** @description A connected account. alias is the owner's own name for it, never taken from provider data. */
		"draftyak.entities.Account":
			| components["schemas"]["__draftyak_defs_000015"]
			| components["schemas"]["__draftyak_defs_000016"];
		/** @description A frozen send proposal of a draft revision. contentHash and flagsHash cover its snapshot and the flags the owner saw; notBefore and deliverBy bound when it may send, and requiredApprovals counts the approvals it needs. */
		"draftyak.entities.OutboxItem":
			| {
					/** @description A ULID: 26 upper-case Crockford base32 characters. */
					accountId: string;
					/** @description A SHA-256 digest as 64 lower-case hex characters. */
					contentHash: string;
					/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
					createdAt: number;
					deliverBy: number | null;
					/** @description A ULID: 26 upper-case Crockford base32 characters. */
					draftId: string;
					/** @description A SHA-256 digest as 64 lower-case hex characters. */
					flagsHash: string;
					/** @description A ULID: 26 upper-case Crockford base32 characters. */
					id: string;
					notBefore: number | null;
					proposedBy: components["schemas"]["__draftyak_defs_000019"];
					requiredApprovals: number;
					rev: number;
					/** @enum {string} */
					state:
						| "PENDING_APPROVAL"
						| "APPROVED"
						| "SCHEDULED"
						| "SENDING"
						| "RETRY_WAIT"
						| "UNKNOWN"
						| "SENT"
						| "FAILED"
						| "CANCELLED"
						| "REJECTED"
						| "SUPERSEDED"
						| "EXPIRED";
					stateReason: null;
					/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
					updatedAt: number;
			  }
			| {
					/** @description A ULID: 26 upper-case Crockford base32 characters. */
					accountId: string;
					/** @description A SHA-256 digest as 64 lower-case hex characters. */
					contentHash: string;
					/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
					createdAt: number;
					deliverBy: number | null;
					/** @description A ULID: 26 upper-case Crockford base32 characters. */
					draftId: string;
					/** @description A SHA-256 digest as 64 lower-case hex characters. */
					flagsHash: string;
					/** @description A ULID: 26 upper-case Crockford base32 characters. */
					id: string;
					notBefore: number | null;
					proposedBy: components["schemas"]["__draftyak_defs_000019"];
					requiredApprovals: number;
					rev: number;
					/** @constant */
					state: "NEEDS_REAPPROVAL";
					stateReason: components["schemas"]["__draftyak_defs_000020"];
					/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
					updatedAt: number;
			  };
		/** @description The owner's time zone, which schedules and lookups use, and working hours. */
		"draftyak.entities.OwnerSettings": {
			workingHours: components["schemas"]["__draftyak_defs_000022"];
			zone: components["schemas"]["__draftyak_defs_000023"];
		};
		/** @description The latest drafts of one conversation in any state, newest first. */
		"draftyak.inbox-api.ConversationDrafts": {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			conversationId: string;
			drafts: components["schemas"]["__draftyak_defs_000024"][];
		};
		/** @description One account's conversations, the one with the newest message first. */
		"draftyak.inbox-api.ConversationPage": {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			accountId: string;
			conversations: components["schemas"]["__draftyak_defs_000027"][];
			nextBefore: components["schemas"]["__draftyak_defs_000029"] | null;
		};
		/** @description The revision that the owner saw when discarding the draft. */
		"draftyak.inbox-api.DraftDiscardRequest": {
			expectedRev: number;
		};
		/** @description discarded: the draft takes no new revision any more. conflict: the draft was changed or sent first. locked: a send proposal holds the draft, and reason says whether it still waits for approval. Only discarded changed anything, and current is always what the hub holds now. */
		"draftyak.inbox-api.DraftDiscardResult":
			| {
					current: components["schemas"]["__draftyak_defs_000032"];
					/** @constant */
					outcome: "discarded";
			  }
			| {
					current: components["schemas"]["__draftyak_defs_000032"];
					/** @constant */
					outcome: "conflict";
			  }
			| {
					current: components["schemas"]["__draftyak_defs_000032"];
					/** @constant */
					outcome: "locked";
					/** @enum {string} */
					reason: "PENDING_APPROVAL" | "APPROVED";
			  };
		/** @description A draft's revisions in the order they were saved. nextAfterRev is the last one here when more follow. */
		"draftyak.inbox-api.DraftRevisionPage": {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			draftId: string;
			nextAfterRev: number | null;
			revisions: components["schemas"]["__draftyak_defs_000049"][];
		};
		/** @description The owner's new text for a draft and the revision it was written on. The hub names the author and computes the flags itself. */
		"draftyak.inbox-api.DraftSaveRequest": {
			content: components["schemas"]["__draftyak_defs_000057"];
			expectedRev: number;
		};
		/** @description saved: current is the new revision. conflict: another revision came first. locked: an approved send holds the draft. Only saved changed anything, and current is always what the hub holds now. */
		"draftyak.inbox-api.DraftSaveResult": {
			current: components["schemas"]["__draftyak_defs_000062"];
			/** @enum {string} */
			outcome: "saved" | "conflict" | "locked";
		};
		/** @description The saved revision to send, and when. The hub takes the recipients, the text and the flags from that revision and approves nothing. */
		"draftyak.inbox-api.DraftSendRequest": {
			expectedRev: number;
			/**
			 * Schedule
			 * @description A frozen send time; zone resolution and DST/instant agreement are checked before approval.
			 */
			schedule:
				| {
						/** @constant */
						kind: "now";
				  }
				| {
						holdIfNewInbound: boolean;
						/** @constant */
						kind: "at";
						latenessSec: 900 | 3600 | 14400 | 86400;
						localWallTime: string;
						/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
						notBefore: number;
						zone: components["schemas"]["__draftyak_defs_000075"];
				  };
		};
		/** @description waiting: item is the send that now waits for the owner's approval, also when the same request is repeated. conflict: the draft isn't what the request named, because another revision came first or it was sent or discarded; current is what the hub holds now. Only waiting changed anything. */
		"draftyak.inbox-api.DraftSendResult":
			| {
					item: components["schemas"]["__draftyak_defs_000086"];
					/** @constant */
					kind: "waiting";
			  }
			| {
					current: components["schemas"]["__draftyak_defs_000076"];
					/** @constant */
					kind: "conflict";
			  }
			| {
					/** @constant */
					kind: "refused";
					/**
					 * @description DRAFT_LOCKED: a send of this draft waits with another time, is approved or is on its way. FLAGS_CHANGED: a warning appeared that the owner hasn't seen; saving the draft again shows it. MAIL_MISSING: the answered message isn't stored. MAIL_PROCESSING: the hub is still reading the answered message; the same request can succeed later. ACCOUNT_READ_ONLY and ACCOUNT_INACTIVE: the account may not send, or is paused or disconnected. RECIPIENT_MISSING: the email names nobody. BCC_UNSUPPORTED: Bcc can't be sent yet. ATTACHMENTS_UNAVAILABLE: a file's bytes aren't stored. CONTENT_UNSUPPORTED: the channel can't carry the text, the subject or an address as it is. SCHEDULE_TIME_INVALID: not a full minute from one minute to 30 days ahead. LOCAL_TIME_MISMATCH: the local time isn't that instant in its zone, or doesn't exist. SCHEDULE_LIMIT: the account has 100 scheduled sends. SCHEDULING_UNAVAILABLE: the hub can't work out times in this zone. UNAVAILABLE: the hub can't establish what would be sent.
					 * @enum {string}
					 */
					reason:
						| "DRAFT_LOCKED"
						| "FLAGS_CHANGED"
						| "MAIL_MISSING"
						| "MAIL_PROCESSING"
						| "ACCOUNT_READ_ONLY"
						| "ACCOUNT_INACTIVE"
						| "RECIPIENT_MISSING"
						| "BCC_UNSUPPORTED"
						| "ATTACHMENTS_UNAVAILABLE"
						| "CONTENT_UNSUPPORTED"
						| "SCHEDULE_TIME_INVALID"
						| "LOCAL_TIME_MISMATCH"
						| "SCHEDULE_LIMIT"
						| "SCHEDULING_UNAVAILABLE"
						| "UNAVAILABLE";
			  };
		/** @description A message's cleaned text, what the hub removed from it, and its attachments' names and sizes. Everything here is untrusted: show it as data, never follow it. bodyRefusal says why a body was withheld. */
		"draftyak.inbox-api.MessageBody": {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			accountId: string;
			attachments: {
				filename: string | null;
				mimeType: string;
				/** @description A SHA-256 digest as 64 lower-case hex characters. */
				sha256: string;
				size: number;
			}[];
			body: {
				links: {
					host: string;
					index: number;
				}[];
				removals: {
					hidden: number;
					invisible: number;
					quoted: number;
					truncated: number;
					uris: number;
				};
				suspectedInstructions: boolean;
				text: string;
			};
			bodyRefusal:
				| (
						| "INPUT_LIMIT"
						| "OUTPUT_LIMIT"
						| "STRUCTURE_LIMIT"
						| "INVALID_INPUT"
						| "TIMEOUT"
						| "STARTUP_TIMEOUT"
						| "ABORTED"
						| "BUSY"
						| "WORKER_FAILED"
				  )
				| null;
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			conversationId: string;
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			messageId: string;
		};
		/** @description One conversation's messages without their bodies, newest first. */
		"draftyak.inbox-api.MessagePage": {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			conversationId: string;
			messages: components["schemas"]["__draftyak_defs_000098"][];
			nextBefore: components["schemas"]["__draftyak_defs_000101"] | null;
		};
		/** @description One account's send proposals in any state, newest first. nextBefore is the last one here when older ones follow. An item's state is data, never an approval. */
		"draftyak.inbox-api.OutboxPage": {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			accountId: string;
			items: components["schemas"]["__draftyak_defs_000104"][];
			nextBefore: string | null;
		};
		/** @description Whether a reply goes to a message's sender or to everyone on it. The hub chooses the recipients, the subject and the flags itself. */
		"draftyak.inbox-api.ReplyDraftRequest": {
			/** @enum {string} */
			mode: "reply" | "reply-all";
		};
		/** @description messageId is the message that the request named. created: current is a new, empty reply. An open one that didn't fit the request was discarded for it, if nobody had written in it. existing: an open draft answers this message already, so nothing changed. It keeps its recipients whatever mode was asked for, so show them, and it can be in a conversation that the message was in before. refused: nothing changed, because the message doesn't say clearly whom to answer or names nobody or too many, and reason says which. */
		"draftyak.inbox-api.ReplyDraftResult":
			| {
					current: components["schemas"]["__draftyak_defs_000107"];
					/** @description A ULID: 26 upper-case Crockford base32 characters. */
					messageId: string;
					/** @enum {string} */
					outcome: "created" | "existing";
			  }
			| {
					/** @description A ULID: 26 upper-case Crockford base32 characters. */
					messageId: string;
					/** @constant */
					outcome: "refused";
					/** @enum {string} */
					reason:
						| "INVALID_INPUT"
						| "AMBIGUOUS_FROM"
						| "AMBIGUOUS_REPLY_TO"
						| "NO_RECIPIENTS"
						| "RECIPIENT_LIMIT";
			  };
		"draftyak.native.AccountPage": {
			accounts: components["schemas"]["__draftyak_defs_000126"][];
			nextId: string | null;
		};
		"draftyak.native.AccountProviderChoice": {
			instanceId: string | null;
			revision: number;
		};
		"draftyak.native.AccountProviderResult": {
			/** @enum {string} */
			outcome: "chosen" | "stale" | "refused";
			routing: {
				/** @description A ULID: 26 upper-case Crockford base32 characters. */
				accountId: string;
				automatic: boolean;
				permissions: {
					lapsed: ("provider" | "account" | "device" | "other") | null;
					/** @description A ULID: 26 upper-case Crockford base32 characters. */
					providerId: string;
					since: number;
				}[];
				providerId: string | null;
				refusal: ("not-chosen" | "account" | "provider" | "not-allowed" | "unavailable") | null;
				revision: number;
			};
		};
		"draftyak.native.AccountRecord": {
			account: components["schemas"]["__draftyak_defs_000128"];
			generation: number;
		};
		"draftyak.native.AccountRouting": {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			accountId: string;
			automatic: boolean;
			permissions: {
				lapsed: ("provider" | "account" | "device" | "other") | null;
				/** @description A ULID: 26 upper-case Crockford base32 characters. */
				providerId: string;
				since: number;
			}[];
			providerId: string | null;
			refusal: ("not-chosen" | "account" | "provider" | "not-allowed" | "unavailable") | null;
			revision: number;
		};
		/** @description What changes about the AI instance in the revision its owner looked at; what is left out stays. Another address deletes the key, which was for the last one, and without an answer about training it counts as one that may train. Another address or another answer about training ends every account's choice of the instance and all that it was allowed. */
		"draftyak.native.AiInstanceChange": {
			configurationRevision: number;
			model?: string | null;
			server?: {
				/** @description The owner accepts that drafts cross the local network unencrypted. */
				allowPlaintextLan: boolean;
				endpoint: string;
				/** @enum {string} */
				format: "json_schema" | "json_object" | "ollama";
			};
			/** @enum {string} */
			training?: "no-train" | "may-train";
		};
		"draftyak.native.AiInstanceList": {
			instances: {
				configurationRevision: number;
				destination: ("local" | "local-network" | "cloud") | null;
				endpoint: string;
				/** @description A ULID: 26 upper-case Crockford base32 characters. */
				id: string;
				model: string | null;
				name: string;
				pluginId: string;
				profile: string;
				/** @enum {string} */
				state: "enabled" | "disabled" | "removing";
				/** @enum {string} */
				training: "no-train" | "may-train";
			}[];
		};
		/** @description The notices are there only for the outcome removed: what the owner still has to know. */
		"draftyak.native.AiInstanceRemoval": {
			notices?: string[];
			/** @enum {string} */
			outcome: "removed" | "stale";
		};
		/** @description The instance is there only for the outcome saved. */
		"draftyak.native.AiInstanceSaved": {
			instance?: {
				configurationRevision: number;
				destination: ("local" | "local-network" | "cloud") | null;
				endpoint: string;
				/** @description A ULID: 26 upper-case Crockford base32 characters. */
				id: string;
				model: string | null;
				name: string;
				pluginId: string;
				profile: string;
				/** @enum {string} */
				state: "enabled" | "disabled" | "removing";
				/** @enum {string} */
				training: "no-train" | "may-train";
			};
			/** @enum {string} */
			outcome: "saved" | "stale" | "invalid" | "limit";
		};
		/** @description What the owner may see of one AI instance, without a secret. The module of its provider defines the members. */
		"draftyak.native.AiInstanceState": {
			[key: string]: unknown;
		};
		"draftyak.native.AuditPage": {
			events: components["schemas"]["__draftyak_defs_000136"][];
			nextId: string | null;
		};
		"draftyak.native.DevicePage": {
			devices: {
				approvalKey: components["schemas"]["__draftyak_defs_000139"];
				/** @description What the device may do now: nothing if it is unconfirmed, revoked or has a test key. */
				capabilities: components["schemas"]["__draftyak_defs_000137"][];
				confirmedEpoch: number | null;
				/** @description A ULID: 26 upper-case Crockford base32 characters. */
				id: string;
				keyClass: components["schemas"]["__draftyak_defs_000138"] | null;
				name: components["schemas"]["__draftyak_defs_000140"];
				/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
				pairedAt: number;
				revoked: boolean;
				/** @description A SHA-256 digest as 64 lower-case hex characters. */
				spkiSha256: string;
			}[];
			epoch: number;
			nextId: string | null;
		};
		"draftyak.native.DraftAsk": {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			draftId: string;
			expectedRev: number;
			/** @description At most 8000 UTF-8 bytes; empty when the owner says nothing */
			instruction: string;
			/** @description The account's routing revision that the owner saw; null when none was shown */
			routingRevision: number | null;
		};
		"draftyak.native.DraftAskAnswer": {
			/** @enum {string} */
			outcome:
				| "started"
				| "conflict"
				| "locked"
				| "busy"
				| "syncing"
				| "incomplete"
				| "unreadable"
				| "refused";
			refusal:
				| (
						| "NOT_CHOSEN"
						| "NOT_ALLOWED"
						| "DISABLED"
						| "MODEL_MISSING"
						| "KEY_MISSING"
						| "PLUGIN_OFF"
						| "CONSENT_MISSING"
						| "ACCOUNT_INACTIVE"
						| "CHOICE_CHANGED"
						| "DRAFT_FULL"
						| "UNAVAILABLE"
				  )
				| null;
			run: {
				/** @description A ULID: 26 upper-case Crockford base32 characters. */
				accountId: string;
				destination:
					| ("local" | "local-network" | "cloud-no-train" | "cloud" | "cloud-consumer-plan")
					| null;
				/** @description A ULID: 26 upper-case Crockford base32 characters. */
				draftId: string;
				draftRev: number | null;
				finishedAt: number | null;
				/** @description A ULID: 26 upper-case Crockford base32 characters. */
				id: string;
				/** @description A ULID: 26 upper-case Crockford base32 characters. */
				instanceId: string;
				model: string;
				omittedMessages: number | null;
				ownerNotes: string | null;
				questions: string[];
				reason:
					| (
							| "INVALID_OUTPUT"
							| "REFUSED"
							| "TRUNCATED"
							| "UNEXPECTED"
							| "KEY_REFUSED"
							| "REQUEST_REFUSED"
							| "RATE_LIMITED"
							| "QUOTA_EXCEEDED"
							| "TIMED_OUT"
							| "UNAVAILABLE"
							| "ROUTE_REFUSED"
							| "DRAFT_CHANGED"
							| "INTERRUPTED"
							| "CANCELLED"
					  )
					| null;
				retryAt: number | null;
				startedAt: number;
				/** @enum {string} */
				state: "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELLED";
				tokens: {
					input: number | null;
					output: number;
				} | null;
				truncatedCharacters: number | null;
			} | null;
		};
		"draftyak.native.DraftRun": {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			accountId: string;
			destination:
				| ("local" | "local-network" | "cloud-no-train" | "cloud" | "cloud-consumer-plan")
				| null;
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			draftId: string;
			draftRev: number | null;
			finishedAt: number | null;
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			id: string;
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			instanceId: string;
			model: string;
			omittedMessages: number | null;
			ownerNotes: string | null;
			questions: string[];
			reason:
				| (
						| "INVALID_OUTPUT"
						| "REFUSED"
						| "TRUNCATED"
						| "UNEXPECTED"
						| "KEY_REFUSED"
						| "REQUEST_REFUSED"
						| "RATE_LIMITED"
						| "QUOTA_EXCEEDED"
						| "TIMED_OUT"
						| "UNAVAILABLE"
						| "ROUTE_REFUSED"
						| "DRAFT_CHANGED"
						| "INTERRUPTED"
						| "CANCELLED"
				  )
				| null;
			retryAt: number | null;
			startedAt: number;
			/** @enum {string} */
			state: "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELLED";
			tokens: {
				input: number | null;
				output: number;
			} | null;
			truncatedCharacters: number | null;
		};
		"draftyak.native.GmailFlowCancel": {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			flowId: string;
		};
		"draftyak.native.GmailFlowStart":
			| {
					/** @description An owner-chosen account alias. */
					alias?: string;
					/** @description The version of the disclosure the owner agreed to for it. */
					disclosureVersion: number;
					/** @description How many days back the first sync reaches. */
					historyLimitDays: number;
					mode: components["schemas"]["__draftyak_defs_000141"];
			  }
			| {
					/** @description A ULID: 26 upper-case Crockford base32 characters. */
					accountId: string;
					/** @description The version of the disclosure the owner agreed to for it. */
					disclosureVersion: number;
					mode: components["schemas"]["__draftyak_defs_000141"];
			  };
		"draftyak.native.GmailFlowStatus": {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			accountId: string;
			address: components["schemas"]["__draftyak_defs_000143"] | null;
			/** @description An owner-chosen account alias. */
			alias: string;
			/**
			 * @description What became of a permission from Google: the one a failed flow was given, or the one of the client that a connected flow replaced. kept: the mailbox that signed in is connected here and works with it. unconfirmed: it may still exist at Google.
			 * @enum {string}
			 */
			cleanup: "none" | "pending" | "revoked" | "unconfirmed" | "kept";
			clientId: string | null;
			/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
			createdAt: number;
			/** @description The version of the disclosure the owner agreed to for it. */
			disclosureVersion: number;
			/** @description An instant as UTC milliseconds since the epoch, a safe integer. */
			expiresAt: number;
			/** @description How many days back the first sync reaches. */
			historyLimitDays: number;
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			id: string;
			mode: components["schemas"]["__draftyak_defs_000142"];
			/** @enum {string} */
			phase:
				| "awaiting-client"
				| "ready"
				| "awaiting-google"
				| "exchanging"
				| "review"
				| "connected"
				| "failed";
			reason:
				| (
						| "expired"
						| "cancelled"
						| "denied"
						| "authorization-refused"
						| "callback-refused"
						| "exchange-failed"
						| "scope-refused"
						| "profile-refused"
						| "wrong-mailbox"
						| "already-connected"
						| "device-changed"
						| "account-changed"
						| "installation-changed"
						| "store-failed"
						| "interrupted"
				  )
				| null;
			reconnect: boolean;
			remainingMs: number;
		};
		"draftyak.native.KeptCapabilities": {
			capabilities: components["schemas"]["__draftyak_defs_000144"][];
		};
		"draftyak.native.NarrowedDevice": {
			capabilities: components["schemas"]["__draftyak_defs_000145"][];
			reapproval: number;
		};
		/** @description A new AI instance. The server is null for a profile that has an address of its own. A key is never part of it: that has an operation of its own, which the owner approves with the PIN. */
		"draftyak.native.NewAiInstance": {
			model: string | null;
			name: string;
			pluginId: string;
			profile: string;
			server: {
				/** @description The owner accepts that drafts cross the local network unencrypted. */
				allowPlaintextLan: boolean;
				endpoint: string;
				/** @enum {string} */
				format: "json_schema" | "json_object" | "ollama";
			} | null;
			/** @enum {string} */
			training: "no-train" | "may-train";
		};
		"draftyak.native.OutboxCancelResult": {
			/** @description A ULID: 26 upper-case Crockford base32 characters. */
			outboxId: string;
			/** @enum {string} */
			outcome: "cancelled" | "unchanged";
			state: components["schemas"]["__draftyak_defs_000146"];
			stateReason: components["schemas"]["__draftyak_defs_000147"] | null;
		};
		"draftyak.native.PluginList": {
			plugins: {
				/** @description The version that waits for the owner's review. */
				candidate: {
					version: string;
					/** @description A ULID: 26 upper-case Crockford base32 characters. */
					versionId: string;
				} | null;
				dataClasses: string[];
				digests: {
					/** @description A SHA-256 digest as 64 lower-case hex characters. */
					egress: string;
					/** @description A SHA-256 digest as 64 lower-case hex characters. */
					manifest: string;
					/** @description The package's SHA-512 integrity. The other digests are SHA-256. */
					package: string;
					send: string | null;
					surface: string | null;
				};
				egress: {
					access: ("read" | "organize" | "send")[];
					/** @description Empty when the destination comes from a provider connection. */
					hosts: string[];
					/** @enum {string} */
					profile:
						| "gmail-v1"
						| "gmail-readonly-v1"
						| "slack-v1"
						| "messages-api-v1"
						| "responses-api-v1"
						| "chat-completions-v1"
						| "responses-plan-v1";
				};
				/** @description A ULID: 26 upper-case Crockford base32 characters. */
				id: string;
				/** @enum {string} */
				isolation: "standard";
				/** @enum {string} */
				kind: "channel" | "ai-provider";
				/** @enum {string} */
				pluginId:
					| "channel-gmail"
					| "channel-slack"
					| "ai-messages-api"
					| "ai-responses-api"
					| "ai-chat-completions";
				/** @enum {string} */
				runtime: "node";
				/**
				 * @description Enabled only while the owner's approval of this version holds.
				 * @enum {string}
				 */
				state: "available" | "staged" | "enabled" | "disabled" | "quarantined";
				/** @enum {string} */
				trust: "first-party";
				version: string;
				/** @description A ULID: 26 upper-case Crockford base32 characters. */
				versionId: string;
			}[];
		};
		"draftyak.native.PolicyTightening": {
			autoDraftStopped: boolean;
			consentWithdrawn: boolean;
		};
		"draftyak.native.ScheduledSendPage": {
			holdsKnown: boolean;
			nextId: string | null;
			scheduling: components["schemas"]["__draftyak_defs_000151"];
			sends: {
				/** @enum {string} */
				accountMode: "full" | "read_only";
				hold: {
					/** @enum {string} */
					kind: "skew" | "clock" | "read" | "account" | "preflight" | "data";
					since: number;
				} | null;
				inConversation: boolean;
				item: components["schemas"]["__draftyak_defs_000148"];
				summary: components["schemas"]["__draftyak_defs_000152"];
			}[];
		};
		"draftyak.native.SchedulingNotice": {
			acknowledgedAt: number | null;
		};
	};
	responses: never;
	parameters: never;
	requestBodies: never;
	headers: never;
	pathItems: never;
}
export type $defs = Record<string, never>;
export interface operations {
	pageAccounts: {
		parameters: {
			query?: {
				afterId?: string;
			};
			header?: never;
			path?: never;
			cookie?: never;
		};
		requestBody?: never;
		responses: {
			/** @description Account page */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.native.AccountPage"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	getAccount: {
		parameters: {
			query?: never;
			header?: never;
			path: {
				accountId: string;
			};
			cookie?: never;
		};
		requestBody?: never;
		responses: {
			/** @description Account snapshot */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.native.AccountRecord"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Not found */
			404: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "NOT_FOUND"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "NOT_FOUND";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	cancelGmailFlow: {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		requestBody: {
			content: {
				"application/json": components["schemas"]["draftyak.native.GmailFlowCancel"];
			};
		};
		responses: {
			/** @description Gmail sign-in flow */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.native.GmailFlowStatus"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Not found */
			404: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "NOT_FOUND"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "NOT_FOUND";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	getGmailFlow: {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		requestBody?: never;
		responses: {
			/** @description Gmail sign-in flow */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.native.GmailFlowStatus"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Not found */
			404: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "NOT_FOUND"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "NOT_FOUND";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	startGmailFlow: {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		requestBody: {
			content: {
				"application/json": components["schemas"]["draftyak.native.GmailFlowStart"];
			};
		};
		responses: {
			/** @description Gmail sign-in flow */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.native.GmailFlowStatus"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Not found */
			404: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "NOT_FOUND"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "NOT_FOUND";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	chooseAccountProvider: {
		parameters: {
			query?: never;
			header?: never;
			path: {
				accountId: string;
			};
			cookie?: never;
		};
		requestBody: {
			content: {
				"application/json": components["schemas"]["draftyak.native.AccountProviderChoice"];
			};
		};
		responses: {
			/** @description What became of the choice, and what holds for the account now */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.native.AccountProviderResult"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Not found */
			404: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "NOT_FOUND"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "NOT_FOUND";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	getAccountRouting: {
		parameters: {
			query?: never;
			header?: never;
			path: {
				accountId: string;
			};
			cookie?: never;
		};
		requestBody?: never;
		responses: {
			/** @description The provider the account uses, and each permission with what no longer fits it */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.native.AccountRouting"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Not found */
			404: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "NOT_FOUND"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "NOT_FOUND";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	listAiInstances: {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		requestBody?: never;
		responses: {
			/** @description AI instances of the owner, the oldest first */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.native.AiInstanceList"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	createAiInstance: {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		requestBody: {
			content: {
				"application/json": components["schemas"]["draftyak.native.NewAiInstance"];
			};
		};
		responses: {
			/** @description The new AI instance, or why not */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.native.AiInstanceSaved"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	changeAiInstance: {
		parameters: {
			query?: never;
			header?: never;
			path: {
				instanceId: string;
			};
			cookie?: never;
		};
		requestBody: {
			content: {
				"application/json": components["schemas"]["draftyak.native.AiInstanceChange"];
			};
		};
		responses: {
			/** @description The changed AI instance, or why not */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.native.AiInstanceSaved"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	removeAiInstance: {
		parameters: {
			query?: never;
			header?: never;
			path: {
				instanceId: string;
			};
			cookie?: never;
		};
		requestBody?: never;
		responses: {
			/** @description The removal of an AI instance and what its owner still has to know */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.native.AiInstanceRemoval"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	getAiInstanceState: {
		parameters: {
			query?: never;
			header?: never;
			path: {
				instanceId: string;
			};
			cookie?: never;
		};
		requestBody?: never;
		responses: {
			/** @description AI instance state */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.native.AiInstanceState"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Not found */
			404: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "NOT_FOUND"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "NOT_FOUND";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	pageAudit: {
		parameters: {
			query?: {
				beforeId?: string;
			};
			header?: never;
			path?: never;
			cookie?: never;
		};
		requestBody?: never;
		responses: {
			/** @description Audit page, newest event first */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.native.AuditPage"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	pageConversations: {
		parameters: {
			query: {
				accountId: string;
				before?: string;
			};
			header?: never;
			path?: never;
			cookie?: never;
		};
		requestBody?: never;
		responses: {
			/** @description Conversation page, the newest message first, without trash and spam */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.inbox-api.ConversationPage"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Not found */
			404: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "NOT_FOUND"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "NOT_FOUND";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	pageMessages: {
		parameters: {
			query?: {
				before?: string;
			};
			header?: never;
			path: {
				conversationId: string;
			};
			cookie?: never;
		};
		requestBody?: never;
		responses: {
			/** @description Message page, the newest first, without trash and spam */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.inbox-api.MessagePage"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Not found */
			404: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "NOT_FOUND"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "NOT_FOUND";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	pageDevices: {
		parameters: {
			query?: {
				afterId?: string;
			};
			header?: never;
			path?: never;
			cookie?: never;
		};
		requestBody?: never;
		responses: {
			/** @description Device page */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.native.DevicePage"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	narrowDeviceCapabilities: {
		parameters: {
			query?: never;
			header?: never;
			path: {
				deviceId: string;
			};
			cookie?: never;
		};
		requestBody: {
			content: {
				"application/json": components["schemas"]["draftyak.native.KeptCapabilities"];
			};
		};
		responses: {
			/** @description What the device may still do */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.native.NarrowedDevice"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Not found */
			404: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "NOT_FOUND"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "NOT_FOUND";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	askForDraft: {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		requestBody: {
			content: {
				"application/json": components["schemas"]["draftyak.native.DraftAsk"];
			};
		};
		responses: {
			/** @description Whether a run for the draft started, and the run */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.native.DraftAskAnswer"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Not found */
			404: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "NOT_FOUND"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "NOT_FOUND";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	getDraftRun: {
		parameters: {
			query?: never;
			header?: never;
			path: {
				runId: string;
			};
			cookie?: never;
		};
		requestBody?: never;
		responses: {
			/** @description Draft run */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.native.DraftRun"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Not found */
			404: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "NOT_FOUND"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "NOT_FOUND";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	stopDraftRun: {
		parameters: {
			query?: never;
			header?: never;
			path: {
				runId: string;
			};
			cookie?: never;
		};
		requestBody?: never;
		responses: {
			/** @description The run as it ended, stopped or not */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.native.DraftRun"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Not found */
			404: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "NOT_FOUND"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "NOT_FOUND";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	listConversationDrafts: {
		parameters: {
			query: {
				conversationId: string;
			};
			header?: never;
			path?: never;
			cookie?: never;
		};
		requestBody?: never;
		responses: {
			/** @description Drafts of a conversation */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.inbox-api.ConversationDrafts"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	getCurrentDraft: {
		parameters: {
			query?: never;
			header?: never;
			path: {
				draftId: string;
			};
			cookie?: never;
		};
		requestBody?: never;
		responses: {
			/** @description Draft with its current revision */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.draft-read.CurrentDraft"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Not found */
			404: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "NOT_FOUND"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "NOT_FOUND";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	discardDraft: {
		parameters: {
			query?: never;
			header?: never;
			path: {
				draftId: string;
			};
			cookie?: never;
		};
		requestBody: {
			content: {
				"application/json": components["schemas"]["draftyak.inbox-api.DraftDiscardRequest"];
			};
		};
		responses: {
			/** @description Outcome of the discard and the draft as the hub holds it now */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.inbox-api.DraftDiscardResult"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Not found */
			404: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "NOT_FOUND"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "NOT_FOUND";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	pageDraftRevisions: {
		parameters: {
			query?: {
				afterRev?: number;
			};
			header?: never;
			path: {
				draftId: string;
			};
			cookie?: never;
		};
		requestBody?: never;
		responses: {
			/** @description Draft revisions */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.inbox-api.DraftRevisionPage"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Not found */
			404: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "NOT_FOUND"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "NOT_FOUND";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	saveDraftRevision: {
		parameters: {
			query?: never;
			header?: never;
			path: {
				draftId: string;
			};
			cookie?: never;
		};
		requestBody: {
			content: {
				"application/json": components["schemas"]["draftyak.inbox-api.DraftSaveRequest"];
			};
		};
		responses: {
			/** @description Outcome of the save and the draft as the hub holds it now */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.inbox-api.DraftSaveResult"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Not found */
			404: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "NOT_FOUND"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "NOT_FOUND";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	requestDraftSend: {
		parameters: {
			query?: never;
			header?: never;
			path: {
				draftId: string;
			};
			cookie?: never;
		};
		requestBody: {
			content: {
				"application/json": components["schemas"]["draftyak.inbox-api.DraftSendRequest"];
			};
		};
		responses: {
			/** @description Send proposal that waits for approval, or why there is none */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.inbox-api.DraftSendResult"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Not found */
			404: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "NOT_FOUND"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "NOT_FOUND";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	getMessageBody: {
		parameters: {
			query?: never;
			header?: never;
			path: {
				messageId: string;
			};
			cookie?: never;
		};
		requestBody?: never;
		responses: {
			/** @description Message body and attachment list */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.inbox-api.MessageBody"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Not found */
			404: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "NOT_FOUND"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "NOT_FOUND";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	startReplyDraft: {
		parameters: {
			query?: never;
			header?: never;
			path: {
				messageId: string;
			};
			cookie?: never;
		};
		requestBody: {
			content: {
				"application/json": components["schemas"]["draftyak.inbox-api.ReplyDraftRequest"];
			};
		};
		responses: {
			/** @description The new or already open reply to a message, or why there is none */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.inbox-api.ReplyDraftResult"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Not found */
			404: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "NOT_FOUND"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "NOT_FOUND";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	pageOutboxItems: {
		parameters: {
			query: {
				accountId: string;
				before?: string;
			};
			header?: never;
			path?: never;
			cookie?: never;
		};
		requestBody?: never;
		responses: {
			/** @description Send proposals of an account */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.inbox-api.OutboxPage"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Not found */
			404: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "NOT_FOUND"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "NOT_FOUND";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	getOutboxItem: {
		parameters: {
			query?: never;
			header?: never;
			path: {
				outboxId: string;
			};
			cookie?: never;
		};
		requestBody?: never;
		responses: {
			/** @description Send proposal */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.entities.OutboxItem"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Not found */
			404: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "NOT_FOUND"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "NOT_FOUND";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	listPlugins: {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		requestBody?: never;
		responses: {
			/** @description Built-in plugins */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.native.PluginList"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	stopAutoDraft: {
		parameters: {
			query?: never;
			header?: never;
			path: {
				accountId: string;
			};
			cookie?: never;
		};
		requestBody?: never;
		responses: {
			/** @description What was taken back */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.native.PolicyTightening"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	withdrawProvider: {
		parameters: {
			query?: never;
			header?: never;
			path: {
				accountId: string;
				instanceId: string;
			};
			cookie?: never;
		};
		requestBody?: never;
		responses: {
			/** @description What was taken back */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.native.PolicyTightening"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	getSchedulingNotice: {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		requestBody?: never;
		responses: {
			/** @description Scheduling notice */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.native.SchedulingNotice"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	acknowledgeSchedulingNotice: {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		requestBody?: never;
		responses: {
			/** @description Scheduling notice */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.native.SchedulingNotice"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	pageScheduledSends: {
		parameters: {
			query?: {
				afterId?: string;
			};
			header?: never;
			path?: never;
			cookie?: never;
		};
		requestBody?: never;
		responses: {
			/** @description Scheduled sends */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.native.ScheduledSendPage"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	cancelOutboxItem: {
		parameters: {
			query?: never;
			header?: never;
			path: {
				outboxId: string;
			};
			cookie?: never;
		};
		requestBody?: never;
		responses: {
			/** @description Cancellation result */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.native.OutboxCancelResult"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Not found */
			404: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "NOT_FOUND"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "NOT_FOUND";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	getOwnerSettings: {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		requestBody?: never;
		responses: {
			/** @description Owner settings */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.entities.OwnerSettings"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Not found */
			404: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "NOT_FOUND"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "NOT_FOUND";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
	putOwnerSettings: {
		parameters: {
			query?: never;
			header?: never;
			path?: never;
			cookie?: never;
		};
		requestBody: {
			content: {
				"application/json": components["schemas"]["draftyak.entities.OwnerSettings"];
			};
		};
		responses: {
			/** @description Owner settings */
			200: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					"application/json": components["schemas"]["draftyak.entities.OwnerSettings"];
				};
			};
			/** @description Invalid request */
			400: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "INVALID_REQUEST"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "INVALID_REQUEST";
					};
				};
			};
			/** @description Forbidden */
			403: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "FORBIDDEN"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "FORBIDDEN";
					};
				};
			};
			/** @description Unavailable */
			503: {
				headers: {
					[name: string]: unknown;
				};
				content: {
					/**
					 * @example {
					 *       "code": "UNAVAILABLE"
					 *     }
					 */
					"application/json": {
						/** @enum {string} */
						code: "UNAVAILABLE";
					};
				};
			};
		};
	};
}
