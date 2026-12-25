import type {
	AiRoutingIntents,
	RoutingAbilities,
	RoutingProvider,
} from "../src/features/ai-routing/AiRoutingScreen.tsx";

/** A window and a hub that can do all that the routing screen knows. */
export const EVERYTHING: RoutingAbilities = {
	approvalWindow: true,
	permissions: true,
	withdraw: true,
	choose: true,
	add: true,
	change: true,
	remove: true,
};

const refuse = async () => "refused" as const;
/** For tests that press no button of the routing screen. */
export const REFUSING: AiRoutingIntents = {
	requestPermission: refuse,
	withdrawPermission: refuse,
	chooseProvider: refuse,
	enterKey: refuse,
	addProvider: refuse,
	changeProvider: refuse,
	removeProvider: async () => ({ answer: "refused", notices: [] }),
};

/** A provider on the internet that is paid for in this mode. */
export const hostedProvider = (id: string, mode: string): RoutingProvider => ({
	id,
	name: "DYTEST one",
	hosted: true,
	mode,
	endpoint: "https://models.example.invalid/v1",
	destination: "cloud",
	model: "dytest-1",
	training: "no-train",
	state: "enabled",
	revision: 1,
});
