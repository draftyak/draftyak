import { writeFileSync } from "node:fs";
import path from "node:path";
import type { CredentialKindRegistry } from "../../src/credentials/registry.ts";
import type {
	HubComposed,
	HubComposition,
	HubCompositionAdapter,
	HubCompositionContext,
	HubCompositionPlugin,
} from "../../src/kernel/composition.ts";
import { HUB_COMPOSITION_RUNTIME } from "../../src/kernel/composition-runtime.ts";
import type { GuardedProviderBroker } from "../../src/plugins/broker/provider-production.ts";
import type { SqlReader } from "../../src/store/store.ts";
import type { SessionFixture } from "./session-helpers.ts";

const NOTES = "CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT NOT NULL) STRICT;";

export interface NoteHooks {
	readonly plugins?: readonly HubCompositionPlugin[];
	readonly credentialKinds?: CredentialKindRegistry;
	/** Runs once the module's own schema is migrated. */
	compose?(context: HubCompositionContext): unknown;
	close?(context: HubCompositionContext): unknown;
	/** Replaces what compose answers. */
	answer?(composed: HubComposed): unknown;
}
export interface NoteModule {
	readonly composition: HubComposition;
	/** The context of each compose call. */
	readonly contexts: HubCompositionContext[];
	/** The context of each close call. */
	readonly closes: HubCompositionContext[];
}

/** An optional module that keeps one table of notes in the hub's store. */
export function noteModule(f: SessionFixture, hooks: NoteHooks = {}): NoteModule {
	const migrations = f.scratch();
	writeFileSync(path.join(migrations, "0001_notes.sql"), NOTES);
	const contexts: HubCompositionContext[] = [];
	const closes: HubCompositionContext[] = [];
	const adapter: HubCompositionAdapter = (runtime) =>
		Object.freeze({
			entry: { namespace: "notes", migrations },
			...(hooks.plugins && { plugins: hooks.plugins }),
			credentialKinds: hooks.credentialKinds ?? new runtime.CredentialKindRegistry(),
			async compose(context: HubCompositionContext) {
				contexts.push(context);
				await context.store.migrate("notes");
				await hooks.compose?.(context);
				const composed: HubComposed = {
					registry: runtime.createAiProfileRegistry(runtime.builtinRegistrations),
					wrap: (inner) => inner as unknown as GuardedProviderBroker,
					beginCall: () => ({}),
					closeCall: () => undefined,
					approvalWindow: () => ({
						subjects: {},
						authorization: () => ({ status: 404, body: {} }),
					}),
					readState: () => ({}),
					async close() {
						closes.push(context);
						await hooks.close?.(context);
					},
				};
				return (hooks.answer ? hooks.answer(composed) : composed) as HubComposed;
			},
		});
	return { composition: adapter(HUB_COMPOSITION_RUNTIME), contexts, closes };
}

export const addNote = ({ store }: Pick<HubCompositionContext, "store">, body: string): void => {
	store.write((tx) => tx.run("INSERT INTO main.notes(body) VALUES(?)", [body]));
};
export const notes = (db: SqlReader): string[] =>
	db.all<{ body: string }>("SELECT body FROM main.notes ORDER BY id").map(({ body }) => body);
