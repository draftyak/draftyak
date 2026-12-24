import {
	checkSiwcL2Response,
	SIWC_L2_ERRORS,
	type SiwcAuthorization,
	type SiwcL2Error,
	type SiwcL2ErrorCode,
} from "../../../packages/protocol-siwc/src/siwc-l2.ts";
import {
	type SiwcConnectSubject,
	type SiwcConnectSubjectPorts,
	type SiwcSubjectBuilder,
	siwcConnectSubject,
} from "./connect-subject.ts";
import { type SiwcDisconnectSubject, siwcDisconnectSubject } from "./disconnect-subject.ts";
import type { SiwcInstances } from "./instance-gate.ts";
import type { SiwcSignIn } from "./signin.ts";

// What the approval window needs from the sign-in: the two review subjects and the answer of
// M1.29's authorization route, GET /device/v1/ai/<id>/authorization.

export interface SiwcAuthorizationAnswer {
	readonly status: number;
	readonly body: SiwcAuthorization | SiwcL2Error;
}
export type SiwcAuthorizationRoute = (id: string, device: string) => SiwcAuthorizationAnswer;

const refused = (code: SiwcL2ErrorCode): SiwcAuthorizationAnswer =>
	Object.freeze({ status: SIWC_L2_ERRORS[code], body: Object.freeze({ code }) });

/**
 * Answers op `id` to `device`, the caller the hub already admitted as a confirmed admin device. Only
 * the device that approved the op learns anything of it, and only an open sign-in gives its URL.
 */
export function siwcAuthorizationRoute(
	signIn: Pick<SiwcSignIn, "actor" | "flow">,
): SiwcAuthorizationRoute {
	return (id, device) => {
		const approver = signIn.actor(id);
		if (approver?.kind !== "device" || approver.id !== device) return refused("NOT_FOUND");
		const flow = signIn.flow(id);
		// Still starting: the listener or the issuer's metadata is on its way.
		if (flow === undefined) return refused("UNAVAILABLE");
		if (flow.state === "port-in-use") return refused("PORT_IN_USE");
		if (flow.state !== "open") return refused("STALE");
		const remainingMs = Math.floor(flow.remainingMs());
		if (remainingMs <= 0) return refused("STALE");
		const { authorizationUrl, expiresAt } = flow;
		const body = Object.freeze({ id, authorizationUrl, expiresAt, remainingMs });
		if (!checkSiwcL2Response("authorization", body)) return refused("UNAVAILABLE");
		return Object.freeze({ status: 200, body });
	};
}

/** What only the hub knows: how it runs, and the facts of the device that asks. */
export type SiwcWindowHub = Pick<SiwcConnectSubjectPorts, "mode" | "device">;

export interface SiwcSignInWindow {
	/** The review of each kind of op that a device may ask for. */
	readonly subjects: {
		readonly "ai.credential-connect": SiwcSubjectBuilder<SiwcConnectSubject>;
		readonly "ai.credential-disconnect": SiwcSubjectBuilder<SiwcDisconnectSubject>;
	};
	readonly authorization: SiwcAuthorizationRoute;
}

export function siwcSignInWindow(
	signIn: SiwcSignIn,
	instances: SiwcInstances,
	{ mode, device }: SiwcWindowHub,
): SiwcSignInWindow {
	const ports = { instances, facts: signIn.facts, mode, device };
	return Object.freeze({
		subjects: Object.freeze({
			"ai.credential-connect": siwcConnectSubject(ports),
			"ai.credential-disconnect": siwcDisconnectSubject(ports),
		}),
		authorization: siwcAuthorizationRoute(signIn),
	});
}
