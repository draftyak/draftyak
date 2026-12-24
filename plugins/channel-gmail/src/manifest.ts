import { CHANNEL_V1 } from "@draftyak/protocol/channel-v1";
import type { PluginManifestV1 } from "@draftyak/protocol/manifest";

const modify = ["openid", "email", "https://www.googleapis.com/auth/gmail.modify"];
const readonly = ["openid", "email", "https://www.googleapis.com/auth/gmail.readonly"];

const declaration: PluginManifestV1 = {
	id: "channel-gmail",
	version: "0.0.0",
	kind: "channel",
	contract: { extension: CHANNEL_V1, version: 1 },
	sdk: "1.0.0",
	runtime: "node",
	isolation: "standard",
	auth: {
		kind: "oauth2-pkce-loopback",
		endpoints: {
			authorization: "https://accounts.google.com/o/oauth2/v2/auth",
			token: "https://oauth2.googleapis.com/token",
			revocation: "https://oauth2.googleapis.com/revoke",
		},
		scopes: modify,
		requiredGrantedScopes: [...modify],
		modes: { read_only: { scopes: readonly, requiredGrantedScopes: [...readonly] } },
	},
	credentials: { mode: "brokered", urlSecrets: [] },
	permissions: {},
	dataClasses: ["gmail.metadata", "gmail.content"],
	egress: { profile: "gmail-v1" },
	send: { render: "gmail-rfc5322" },
	license: "Apache-2.0",
};

// This traversal sees only the declaration above, never caller or provider data.
function freezeDeclaration(value: unknown): void {
	if (value === null || typeof value !== "object") return;
	for (const child of Object.values(value)) freezeDeclaration(child);
	Object.freeze(value);
}
freezeDeclaration(declaration);

/** Declarations only; the host owns installation, credentials and every effect. */
export const GMAIL_PLUGIN_MANIFEST: PluginManifestV1 = declaration;
