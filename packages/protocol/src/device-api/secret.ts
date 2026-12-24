import * as z from "zod";
import { patterned } from "../entities/common.ts";
import type { AiProfile } from "../manifest/ai-http.ts";
import { DisplayName } from "../pairing.ts";
import { Ulid } from "../scalars.ts";
import { isExactAddress } from "./addresses.ts";

export interface OperationSecret {
	readonly secret: string;
}
const operationSecret = z.strictObject({
	secret: patterned(/^[!-~]+$/, 8192).meta({
		description: "What the owner typed or pasted: visible ASCII, refused rather than trimmed.",
	}),
});
export const OperationSecret: z.ZodType<OperationSecret> = z
	// zod's own error names the unknown members, inherited ones too, and a misplaced secret can be
	// one of the names.
	.preprocess((body, context) => {
		let unknown = 0;
		if (typeof body === "object" && body !== null)
			for (const name in body) if (name !== "secret") unknown++;
		if (unknown > 0) context.addIssue(`${unknown} unknown member(s)`);
		return body;
	}, operationSecret)
	.meta({
		id: "draftyak.device-api.OperationSecret",
		description:
			"The one secret a pending operation takes, sent once by the device that created it. The " +
			"operation's own record says what the secret is for.",
	});
export interface OperationSecretHeld {
	readonly id: string;
}
export const OperationSecretHeld: z.ZodType<OperationSecretHeld> = z
	.strictObject({ id: Ulid })
	.meta({
		id: "draftyak.device-api.OperationSecretHeld",
		description: "The operation that now holds its secret. Nothing describes the secret itself.",
	});

// The AI profiles whose credential is an API key.
const keyProfiles = ["messages-api-v1", "responses-api-v1", "chat-completions-v1"] as const;

// A scheme, host, optional port and path: user information, a query and a fragment, which could
// each carry a key, have no place in the form, and nor does an escape.
const ENDPOINT =
	/^(https?):\/\/([a-z0-9.-]+|\[[0-9a-f:]+\])(?::([0-9]+))?(\/[A-Za-z0-9._~!$&'()*+,;=:@/-]*)$/;
function isEndpoint(text: string): boolean {
	const [, scheme, host, port, path] = ENDPOINT.exec(text) ?? [];
	const standard = scheme === "https" ? "443" : "80";
	return (
		path !== undefined &&
		port !== standard &&
		isExactAddress(`${host}:${port ?? standard}`) &&
		!path.split("/").some((segment) => segment === "." || segment === "..")
	);
}

export interface AdminSecretSetSubject {
	readonly v: 1;
	readonly intent: "set" | "replace";
	readonly instanceId: string;
	readonly configurationRevision: number;
	readonly pluginId: string;
	readonly providerName: string;
	readonly endpoint: string;
	readonly profile: Extract<AiProfile, (typeof keyProfiles)[number]>;
}
export const AdminSecretSetSubject: z.ZodType<AdminSecretSetSubject> = z
	.strictObject({
		v: z.literal(1),
		intent: z.enum(["set", "replace"]),
		instanceId: Ulid,
		configurationRevision: z.int().min(1),
		pluginId: patterned(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/, 64),
		providerName: DisplayName,
		endpoint: patterned(ENDPOINT, 2048)
			.refine(isEndpoint, { message: "not an endpoint in its one form" })
			.meta({
				description:
					"Where the profile's draft requests go with the key: http or https, a host as pairing " +
					"codes write it, IPv6 as RFC 5952 has it, a port unless it is the scheme's own, and a " +
					"path without a dot segment. JSON Schema can't state every rule.",
			}),
		profile: z.enum(keyProfiles),
	})
	.meta({
		id: "draftyak.device-api.AdminSecretSetSubject",
		description:
			"The AI provider instance a tool.secret-set operation enters or replaces an API key for: " +
			"its id, settings revision, plugin, shown name, endpoint and profile. The key itself is " +
			"never part of the record.",
	});
