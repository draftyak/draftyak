import { afterEach, beforeEach, expect, it } from "vitest";
import type { NewAiInstance } from "../../src/ai/instances/store.ts";
import {
	type HubSession,
	nativeAiInstances,
	nativeAiProviders,
} from "../../src/lifecycle/session.ts";
import { hosted } from "../ai-providers/instances-fixture.ts";
import { bundle } from "../plugins/installer-fixtures.ts";
import { ownedSession, pins } from "./module-plugin-helpers.ts";
import { refusalNow, type SessionFixture, sessionFixture } from "./session-helpers.ts";

let f: SessionFixture;
beforeEach(() => {
	f = sessionFixture("draftyak-session-providers-");
});
afterEach(() => f.remove());

/** Stores an instance for the session's owner and answers its id. */
function stored(session: HubSession, input: NewAiInstance): string {
	const owner = session.devices.currentState().ownerUserId as string;
	const { records } = nativeAiInstances(session);
	return session.store.write((tx) => records.create(tx, owner, input)).id;
}

it("offers one provider pool over its own instances and accounts until it closes", async () => {
	const session = await ownedSession(f, { bundles: pins(bundle("ai-messages-api")) });
	const pool = nativeAiProviders(session);
	expect(nativeAiProviders(session)).toBe(pool);
	const id = stored(session, hosted());
	const unconnected = stored(session, hosted({ model: "claude-opus-5-5" }));
	await expect(pool.provider(id, unconnected)).rejects.toMatchObject({
		code: "AI_INSTANCE_CREDENTIAL_MISSING",
	});
	await expect(pool.provider(id, id)).rejects.toMatchObject({ code: "AI_INSTANCE_MODEL_MISSING" });
	await session.close();
	await expect(pool.provider(id, id)).rejects.toMatchObject({ code: "AI_PROVIDER_UNAVAILABLE" });
	expect(refusalNow(() => nativeAiProviders(session)).code).toBe("SESSION_UNAVAILABLE");
});
