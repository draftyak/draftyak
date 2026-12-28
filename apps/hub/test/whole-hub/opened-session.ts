import type { HubSession } from "../../src/lifecycle/session.ts";

const { promise, resolve } = Promise.withResolvers<HubSession>();
/** The session of the hub in this process, once it is open. */
export const openedSession: Promise<HubSession> = promise;
/** The build of a stage lets the device API pass its session on to this. */
export const passOn: (session: HubSession) => void = resolve;
