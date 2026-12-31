import { afterEach, expect, it, vi } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { PolicyFixture } from "./policy-fixture.ts";

requireLoopbackNetworkGuard();
const PLAN = vi.hoisted(
	() =>
		({ profile: "responses-plan-v1", endpoint: "https://plan.example.com/v1/responses" }) as const,
);
vi.mock("../../src/policy/classification.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../src/policy/classification.ts")>();
	const { withStandInNames } = await import("./names.ts");
	return {
		...actual,
		classifyEndpoint: (...input: Parameters<typeof actual.classifyEndpoint>) =>
			withStandInNames(() => actual.classifyEndpoint(...input)),
	};
});
// The routing rule refuses every plan until it has a line for one. This test gives it that line.
vi.mock("../../src/ai/routing.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../src/ai/routing.ts")>();
	return {
		...actual,
		providerDestination: (...[target, address]: Parameters<typeof actual.providerDestination>) =>
			target.profileId === PLAN.profile && target.endpoint === PLAN.endpoint && address === "cloud"
				? "cloud-consumer-plan"
				: actual.providerDestination(target, address),
	};
});
const { refusalOf, refused } = await import("../m4-pending-admin/fixture.ts");
const { PROVIDER_NAME, policyFixture } = await import("./policy-fixture.ts");

let p: PolicyFixture;
afterEach(() => p.close());

it.each([
	["email", ["training-off"]],
	["chat", ["training-off", "provider-named"]],
] as const)(
	"asks an account for %s to confirm that a plan's training is off, and never lets the plan draft alone",
	async (channel, acknowledgements) => {
		p = await policyFixture();
		const account = channel === "email" ? p.f.createAccount("read_only", "email") : p.chatAccount();
		const instance = p.providers.put(PLAN);
		const destination = "cloud-consumer-plan";
		const { subject } = await p.approve("policy.routing-loosen", [account, instance]);
		expect(subject).toMatchObject({ ...PLAN, destination, training: "no-train", acknowledgements });
		const target = {
			accountId: account,
			instanceId: instance,
			profileId: PLAN.profile,
			provider: channel === "email" ? "gmail" : "slack",
			providerName: PROVIDER_NAME,
			endpoint: PLAN.endpoint,
			destination,
			training: "no-train",
		} as const;
		const stored = p.f.session.store.read((db) =>
			db.get<{ payload: string }>("SELECT payload FROM main.native_provider_consents"),
		);
		expect(JSON.parse(stored?.payload ?? "{}")).toMatchObject({
			target,
			acknowledgement: { providerNamed: channel === "chat", trainingOffAcknowledged: true },
		});
		expect(p.covers(target)).toBe(true);
		expect(p.maySelfDraft(target)).toBe(false);
		expect(await refusalOf(p.open("policy.auto-draft-enable", [account, instance]))).toEqual(
			refused("STALE"),
		);
	},
);
