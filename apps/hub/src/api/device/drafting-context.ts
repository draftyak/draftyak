import {
	type ChosenDraftProvider,
	DraftingService,
	type DraftProviders,
} from "../../ai/drafting-service.ts";
import { NativeDraftPrompts } from "../../ai/prompt.ts";
import { NativeDraftRuns } from "../../ai/runs.ts";
import { Authorizer } from "../../authz/authorizer.ts";
import { NativeReplySourceStore } from "../../drafts/reply-source.ts";
import { NativeDraftRevisions } from "../../drafts/revisions.ts";
import { systemClock } from "../../kernel/clock.ts";
import type { MasterKey } from "../../kernel/master-key.ts";
import { type HubSession, nativeMailServices } from "../../lifecycle/session.ts";
import type { EgressPolicy } from "../../plugins/broker/network/index.ts";
import { NativeProviderConsent } from "../../policy/consent.ts";
import { NativeProviderRouting } from "../../policy/routing.ts";
import { NativeThreadReader } from "../../sync/thread.ts";

/** What drafting needs beside the hub's own services. */
export interface NativeDraftingSources {
	readonly providers: DraftProviders;
	readonly chosenProvider: ChosenDraftProvider;
	readonly network: EgressPolicy;
}
/** Opens the sources for one session. The context that called it closes the providers. */
export type OpenNativeDraftingSources = (session: HubSession) => NativeDraftingSources;

export interface NativeDraftingContext {
	readonly service: DraftingService;
	/** Ends every run and closes the providers; the session still owns its master key. */
	close(): Promise<void>;
}

/** Same-session composition of the draft runs, with the mail services that the sync uses. */
export function openNativeDrafting(
	session: HubSession,
	masterKey: MasterKey,
	openSources: OpenNativeDraftingSources,
): NativeDraftingContext {
	const { store, audit, pins, devices: registry } = session;
	const { accounts, chat, database, jobs, metadata, parsed } = nativeMailServices(session);
	const authorizer = new Authorizer(registry);
	const open: Array<{ destroy(): void }> = [];
	const keep = <T extends { destroy(): void }>(part: T): T => {
		open.push(part);
		return part;
	};
	const destroy = (): void => {
		for (const part of open.splice(0).reverse()) part.destroy();
	};
	try {
		const revisions = keep(new NativeDraftRevisions(store, audit, masterKey));
		const replies = keep(new NativeReplySourceStore(database, store, revisions, parsed, masterKey));
		const consent = keep(
			new NativeProviderConsent(store, database, authorizer, accounts, audit, pins, masterKey),
		);
		const threads = new NativeThreadReader(database, metadata, parsed);
		const { providers, chosenProvider, network } = openSources(session);
		const service = new DraftingService({
			registry,
			authorizer,
			database,
			accounts,
			revisions,
			replies,
			prompts: new NativeDraftPrompts(database, authorizer, accounts, revisions, threads, chat),
			runs: new NativeDraftRuns(store, database, jobs),
			routing: new NativeProviderRouting(consent, network),
			providers,
			chosenProvider,
			clock: systemClock,
		});
		return Object.freeze({
			service,
			close: () => service.close().then(destroy),
		});
	} catch (error) {
		destroy();
		throw error;
	}
}
