import * as z from "zod";
import { ChatAccount } from "../entities/account/chat.ts";
import { EmailAccount } from "../entities/account/email.ts";
import { patterned } from "../entities/common.ts";
import { accountFields, uniqueItems } from "../entities/fields.ts";
import { RoutingDestination } from "../entities/routing.ts";
import type { TrainingPosture } from "../entities/tool.ts";
import { AI_HTTP_PROFILES, type AiProfile } from "../manifest/ai-http.ts";
import { DisplayName } from "../pairing.ts";
import { Ulid } from "../scalars.ts";
import type { AdminAccountSubject } from "./admin.ts";
import { ENDPOINT, isEndpoint } from "./endpoint.ts";

export interface AdminPinChangeSubject {
	readonly scope: "pin";
	readonly ownerUserId: string;
	readonly pinVersion: number;
}
export const AdminPinChangeSubject: z.ZodType<AdminPinChangeSubject> = z
	.strictObject({
		scope: z.literal("pin"),
		ownerUserId: Ulid,
		pinVersion: z
			.int()
			.min(1)
			.max(Number.MAX_SAFE_INTEGER - 1)
			.meta({ description: "The version of the PIN that the change replaces." }),
	})
	.meta({
		id: "draftyak.device-api.AdminPinChangeSubject",
		description:
			"A security.pin-change operation: whose PIN, and the version of it that the change " +
			"replaces, so a record is of no use after another change. The new PIN is a secret and " +
			"never part of the record.",
	});

interface ProviderFields<
	Destination extends RoutingDestination,
	Profile extends AiProfile = AiProfile,
> {
	readonly instance: string;
	readonly providerName: string;
	readonly profile: Profile;
	readonly endpoint: string;
	readonly destination: Destination;
	readonly disclosureVersion: number;
}
const providerFields = {
	instance: Ulid,
	providerName: DisplayName,
	profile: z.enum(AI_HTTP_PROFILES),
	endpoint: patterned(ENDPOINT, 2048)
		.refine(isEndpoint, { message: "not an endpoint in its one form" })
		.meta({
			description:
				"Where the account's content will go: http or https, a host as pairing codes write it, " +
				"IPv6 as RFC 5952 has it, a port unless it is the scheme's own, and a path without a dot " +
				"segment. JSON Schema can't state every rule.",
		}),
	disclosureVersion: z
		.int()
		.min(1)
		.meta({ description: "The version of the disclosure text that the trusted window shows." }),
};
const accountIdentity = {
	account: accountFields.id,
	alias: accountFields.alias,
	createdAt: accountFields.createdAt,
};
// One account, named exactly as AdminAccountSubject names it, with the subject's own members.
const withAccount = <Fields extends z.ZodRawShape>(fields: Fields) =>
	z.discriminatedUnion("channel", [
		z.strictObject({
			channel: z.literal("email"),
			...accountIdentity,
			address: EmailAccount.shape.address,
			...fields,
		}),
		z.strictObject({
			channel: z.literal("chat"),
			...accountIdentity,
			teamId: ChatAccount.shape.teamId,
			selfUserId: ChatAccount.shape.selfUserId,
			...fields,
		}),
	]);
// Without TLS, content goes only to the owner's own machine or network.
const cloudUsesTls = (subject: { destination: string; endpoint: string }): boolean =>
	!subject.destination.startsWith("cloud") || subject.endpoint.startsWith("https:");
// The request names two different ids, so its subject does too.
const twoIds = (subject: { account: string; instance: string }): boolean =>
	subject.account !== subject.instance;

// What the owner confirms by signing, in the order a record lists it: that the provider doesn't
// train on their content, and that they were shown which provider gets it.
const acknowledgements = ["training-off", "provider-named"] as const;
export type RoutingAcknowledgement = (typeof acknowledgements)[number];
// One that isn't needed isn't listed, so each record has one form.
function neededAcknowledgements(channel: string, destination: string): RoutingAcknowledgement[] {
	const needed: RoutingAcknowledgement[] = [];
	if (channel === "chat" || destination === "cloud-consumer-plan") needed.push("training-off");
	if (channel === "chat") needed.push("provider-named");
	return needed;
}

export type AdminRoutingLoosenSubject = AdminAccountSubject &
	ProviderFields<"local-network" | "cloud-no-train" | "cloud" | "cloud-consumer-plan"> & {
		readonly training: Extract<TrainingPosture, "no-train">;
		readonly acknowledgements: readonly RoutingAcknowledgement[];
	};
export const AdminRoutingLoosenSubject: z.ZodType<AdminRoutingLoosenSubject> = withAccount({
	...providerFields,
	destination: RoutingDestination.extract([
		"local-network",
		"cloud-no-train",
		"cloud",
		"cloud-consumer-plan",
	]),
	training: z.literal("no-train"),
	acknowledgements: uniqueItems(z.array(z.enum(acknowledgements)).max(acknowledgements.length)),
})
	.refine(twoIds, { message: "an instance id other than the account's" })
	.refine(cloudUsesTls, { message: "https for a cloud destination" })
	// Any other destination would let a consumer plan pass without training-off.
	.refine(
		({ profile, destination }) =>
			profile !== "responses-plan-v1" || destination === "cloud-consumer-plan",
		{ message: "cloud-consumer-plan for a provider that the owner signs in to" },
	)
	.refine(
		({ channel, destination, acknowledgements: listed }) =>
			listed.join() === neededAcknowledgements(channel, destination).join(),
		{ message: "exactly the acknowledgements this account and destination need, in order" },
	)
	.meta({
		id: "draftyak.device-api.AdminRoutingLoosenSubject",
		description:
			"A policy.routing-loosen operation: the account whose content may go to one more AI " +
			"provider instance, that instance as the hub knows it, where its endpoint leads, the " +
			"owner's declaration that it doesn't train on what it gets, and what the owner confirms by " +
			"signing. A chat account needs training-off and provider-named, and an email account needs " +
			"training-off for cloud-consumer-plan; no other acknowledgement is listed. The profile " +
			"responses-plan-v1, whose provider the owner signs in to, goes only with " +
			"cloud-consumer-plan. A cloud destination needs https, and the account and the instance " +
			"have different ids. JSON Schema can't state these rules.",
	});

export type AdminAutoDraftEnableSubject = AdminAccountSubject &
	ProviderFields<"local" | "cloud-no-train", Exclude<AiProfile, "responses-plan-v1">>;
export const AdminAutoDraftEnableSubject: z.ZodType<AdminAutoDraftEnableSubject> = withAccount({
	...providerFields,
	// Automatic drafting never uses a provider that the owner signs in to.
	profile: providerFields.profile.exclude(["responses-plan-v1"]),
	destination: RoutingDestination.extract(["local", "cloud-no-train"]),
})
	.refine(twoIds, { message: "an instance id other than the account's" })
	.refine(cloudUsesTls, { message: "https for a cloud destination" })
	.meta({
		id: "draftyak.device-api.AdminAutoDraftEnableSubject",
		description:
			"A policy.auto-draft-enable operation: the account whose new mail gets a suggested draft " +
			"without the owner asking each time, and the one AI provider instance that its content " +
			"then goes to by itself, never one that the owner signs in to. It never sends anything. A " +
			"cloud destination needs https, and the account and the instance have different ids. JSON " +
			"Schema can't state these two rules.",
	});
