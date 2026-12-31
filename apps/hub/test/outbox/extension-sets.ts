import type { SendPolicyInput } from "@draftyak/extensions";
import type { ExtensionHost } from "../../src/extensions/registry.ts";
import type { TimerClock } from "../../src/kernel/clock.ts";
import type { SendClaimOptions } from "../../src/outbox/claim.ts";
import type { ExtensionMode } from "../extensions/modes.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { PortFixture } from "./claim-port-fixture.ts";

requireLoopbackNetworkGuard();
const { fixture } = await import("../extensions/helpers.ts");
const { startPolicy } = await import("../extensions/modes.ts");
const { allow, portFixture } = await import("./claim-port-fixture.ts");
const { POLICY_TIMEOUT_MS } = await import("../../src/extensions/policy.ts");
const { ChallengeService } = await import("../../src/identity/challenges.ts");
const { createSendClaims } = await import("../../src/outbox/claim.ts");
const { SendApprovalVerifier } = await import("../../src/outbox/verifier.ts");

/** What a policy can do so that nothing goes out, however well the item was approved. */
export const REFUSALS: readonly (readonly [string, (input: SendPolicyInput) => unknown])[] = [
	["denies", () => ({ kind: "deny", reason: "DYTEST reason" })],
	["asks for more approvals than there are", () => ({ kind: "require", approvals: 2 })],
	["asks for a role", () => ({ kind: "require", approvals: 1, roles: ["owner"] })],
	["allows in words of its own", () => ({ kind: "allow" })],
	["needs no approval", () => ({ kind: "require", approvals: 0 })],
	["adds a word", () => ({ kind: "require", approvals: 1, approved: true })],
	[
		"answers through a getter",
		() => ({
			kind: "require",
			get approvals() {
				return 1;
			},
		}),
	],
	["answers through a proxy", () => new Proxy({ kind: "require", approvals: 1 }, {})],
	["inherits its answer", () => Object.create({ kind: "require", approvals: 1 })],
	["answers with garbage", () => "require 1"],
	["answers nothing", () => undefined],
	[
		"throws",
		() => {
			throw new Error("DYTEST reason");
		},
	],
	["rejects", () => Promise.reject(new Error("DYTEST reason"))],
	["never answers", () => new Promise(() => {})],
	[
		"changes the message",
		({ snapshot }) => {
			Object.assign(snapshot.body, { text: "DYTEST changed" });
			return allow();
		},
	],
];

/** The hub's clock, on which a policy that never answers takes a moment instead of two seconds. */
export const moduleClock = ({ f: { clock } }: PortFixture): TimerClock => ({
	...clock,
	after: (ms, signal) => clock.after(ms === POLICY_TIMEOUT_MS ? 50 : ms, signal),
});

/** The same hub with approvals and claims that ask these modules, as the running hub does. */
export function asking(
	{ f, ...rest }: PortFixture,
	host: Pick<ExtensionHost, "evaluateSendPolicy">,
): PortFixture {
	const { store, audit, registry, authorizer, identity, pins, key } = f.native,
		{ clock, target } = f,
		verifier = new SendApprovalVerifier(store, audit, registry, authorizer, {
			identity,
			target,
			masterKey: key,
			clock,
			policy: {
				id: "extensions",
				evaluate: (input) => host.evaluateSendPolicy(input as SendPolicyInput),
			},
		}),
		challenges = new ChallengeService(store, audit, pins, registry, authorizer, {
			identity,
			send: verifier,
			clock,
		}),
		options: SendClaimOptions = {
			...rest.options,
			verifier,
			policy: {
				async evaluateSendPolicy(input) {
					const decision = await host.evaluateSendPolicy(input);
					await p.during?.();
					return decision;
				},
			},
		},
		p: PortFixture = {
			...rest,
			f: { ...f, verifier, challenges },
			options,
			port: createSendClaims(options),
		};
	return p;
}

/** A hub with one set of modules in its folder. The test answers for one policy among them. */
export async function policyHub(mode: ExtensionMode): Promise<PortFixture> {
	const core = await portFixture(),
		modules = fixture(core.f.native);
	async function close() {
		modules.remove();
		await core.close();
	}
	try {
		const host = await startPolicy(
				modules,
				mode,
				(...given) => {
					p.asked.push(...given);
					return p.answer(given[0]);
				},
				{ clock: moduleClock(core) },
			),
			p: PortFixture = Object.assign(asking(core, host), { close });
		return p;
	} catch (error) {
		await close();
		throw error;
	}
}
