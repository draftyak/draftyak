import { describe, expect, it } from "vitest";
import {
	captureProviderConsentTarget,
	draftsAlone,
	type ProviderConsentTarget,
	type ProviderDestination,
	providerDestination,
	rightlyClassed,
} from "../../src/policy/provider-values.ts";

const MESSAGES = "https://api.anthropic.com/v1/messages";
const RESPONSES = "https://api.openai.com/v1/responses";
const SERVER = "https://model.example.com/v1/chat/completions";
const PLAN = "responses-plan-v1";
const EVERY: readonly ProviderDestination[] = [
	"local",
	"local-network",
	"cloud-no-train",
	"cloud",
	"cloud-consumer-plan",
];
const target = (changes: Partial<ProviderConsentTarget>): ProviderConsentTarget =>
	captureProviderConsentTarget({
		accountId: "01JZZZZZZZZZZZZZZZZZZZZZZA",
		instanceId: "01JZZZZZZZZZZZZZZZZZZZZZZB",
		profileId: "messages-api-v1",
		provider: "gmail",
		providerName: "DYTEST provider",
		endpoint: MESSAGES,
		destination: "local",
		training: "no-train",
		...changes,
	});

describe("where content goes with a provider", () => {
	it.each([
		["messages-api-v1", MESSAGES, "cloud-no-train"],
		["responses-api-v1", RESPONSES, "cloud-no-train"],
		// Any other public address is only the owner's word, the providers' own hosts included.
		["chat-completions-v1", SERVER, "cloud"],
		["chat-completions-v1", MESSAGES, "cloud"],
		["messages-api-v1", RESPONSES, "cloud"],
		["responses-api-v1", MESSAGES, "cloud"],
		["messages-api-v1", SERVER, "cloud"],
		["messages-api-v1", `${MESSAGES}/`, "cloud"],
		["messages-api-v1", "https://api.anthropic.com/v1", "cloud"],
		["messages-api-v1", "https://api.anthropic.com:8443/v1/messages", "cloud"],
		["messages-api-v1", "https://api.anthropic.com.example.com/v1/messages", "cloud"],
		["toString", SERVER, "cloud"],
		[PLAN, RESPONSES, "cloud-consumer-plan"],
		[PLAN, SERVER, "cloud-consumer-plan"],
		["messages-api-v1", MESSAGES.replace("https:", "http:"), undefined],
		["chat-completions-v1", SERVER.replace("https:", "http:"), undefined],
		[PLAN, RESPONSES.replace("https:", "http:"), undefined],
	])("with %s at %s over the internet it is %s", (profileId, endpoint, destination) => {
		const { training } = target({});
		expect(providerDestination({ profileId, endpoint, training }, "cloud")).toBe(destination);
		expect(
			providerDestination({ profileId, endpoint, training: "may-train" }, "cloud"),
		).toBeUndefined();
	});

	it("stays the owner's own computer or network, except for a plan", () => {
		for (const leads of ["local", "local-network"] as const)
			for (const endpoint of [MESSAGES, "http://model.example.com/v1/chat/completions"]) {
				const training = "no-train";
				expect(
					providerDestination({ profileId: "chat-completions-v1", endpoint, training }, leads),
				).toBe(leads);
				expect(providerDestination({ profileId: PLAN, endpoint, training }, leads)).toBeUndefined();
			}
	});

	it("only fits a name that the hub gives it, and lets it draft alone here or at its own address", () => {
		const fitting = (changes: Partial<ProviderConsentTarget>) => {
			const all = EVERY.map((destination) => target({ ...changes, destination }));
			const names = (wanted: (one: ProviderConsentTarget) => boolean) =>
				all.filter(wanted).map(({ destination }) => destination);
			return [names(rightlyClassed), names(draftsAlone)];
		};
		expect(fitting({})).toEqual([
			["local", "local-network", "cloud-no-train"],
			["local", "cloud-no-train"],
		]);
		expect(fitting({ profileId: "chat-completions-v1", endpoint: SERVER })).toEqual([
			["local", "local-network", "cloud"],
			["local"],
		]);
		expect(fitting({ profileId: PLAN })).toEqual([["cloud-consumer-plan"], []]);
		expect(fitting({ training: "may-train" })).toEqual([[], []]);
	});
});
