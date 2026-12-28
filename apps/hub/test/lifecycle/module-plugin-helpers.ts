import { readFileSync } from "node:fs";
import type { HubCompositionPlugin } from "../../src/kernel/composition.ts";
import type { HubSession, HubSessionOptions } from "../../src/lifecycle/session.ts";
import type { BundledPluginPin } from "../../src/plugins/installer/index.ts";
import { COMPOSED, composedProfiles } from "../ai-providers/instances-fixture.ts";
import { bootstrap } from "../authz/native-fixture.ts";
import { exampleKinds } from "../credentials/helpers.ts";
import { type Bundle, bundle } from "../plugins/installer-fixtures.ts";
import { type NoteHooks, type NoteModule, noteModule } from "./composition-helpers.ts";
import { closeSessionTransport, type SessionFixture, sessionTransport } from "./session-helpers.ts";

/** A plugin that only a session's module brings. */
export const MODULE_PLUGIN: HubCompositionPlugin = {
	id: "ai-plan",
	kind: "ai-provider",
	profiles: ["responses-plan-v1"],
};

const vectors = JSON.parse(
	readFileSync(new URL("../../../../spec/vectors/manifests/oauth.json", import.meta.url), "utf8"),
) as { cases: { id: string; manifest: Record<string, unknown> }[] };
const accepted = vectors.cases.find(({ id }) => id === "issuer-oauth-ai-provider")?.manifest;

/** Its package, with a manifest that the protocol accepts for its profile. */
export function moduleBundle(version: string, options: Parameters<typeof bundle>[1] = {}): Bundle {
	const { id } = MODULE_PLUGIN;
	return bundle(id, { version, manifest: { ...accepted, id, version }, ...options });
}

export const pins = (...items: readonly Bundle[]): BundledPluginPin[] =>
	items.map(({ id, lock }) => ({ id, package: lock }));

/** A module that signs in the instances of its own plugin. */
export function signInModule(f: SessionFixture, { answer, ...hooks }: NoteHooks = {}): NoteModule {
	return noteModule(f, {
		plugins: [MODULE_PLUGIN],
		credentialKinds: exampleKinds("example-kind", MODULE_PLUGIN.profiles).kinds,
		answer: (composed) => {
			const own = { ...composed, registry: composedProfiles(COMPOSED) };
			return answer ? answer(own) : own;
		},
		...hooks,
	});
}

/** A session with an owner, so that its plugin registry opens. */
export async function ownedSession(
	f: SessionFixture,
	options: Partial<HubSessionOptions>,
): Promise<HubSession> {
	const key = f.key();
	const session = await f.open({ masterKey: key, ...options });
	const transport = await sessionTransport(session, key, f.folder);
	try {
		await bootstrap(transport);
	} finally {
		await closeSessionTransport(transport);
	}
	return session;
}
