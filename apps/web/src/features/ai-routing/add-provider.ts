import { addedPlugins } from "../ai-mode-store.ts";
import type { ProviderFormat } from "./provider-port.ts";

/** A provider plugin and its billing mode, as the hub names them. */
export interface AddProviderRequest {
	readonly plugin: string;
	readonly mode: string;
}

export interface ProviderChoice extends AddProviderRequest {
	readonly label: string;
	/** The plugin's API profiles. A new provider gets the first one. */
	readonly profiles: readonly [string, ...string[]];
	/** The hub knows a hosted provider's address. Any other is a server of the owner's own. */
	readonly hosted: boolean;
}

export const PROVIDER_CHOICES: readonly ProviderChoice[] = [
	{
		plugin: "ai-messages-api",
		mode: "api-key",
		label: "Messages API",
		profiles: ["messages-api-v1"],
		hosted: true,
	},
	{
		plugin: "ai-responses-api",
		mode: "api-key",
		label: "Responses API",
		profiles: ["responses-api-v1"],
		hosted: true,
	},
	{
		plugin: "ai-chat-completions",
		mode: "none",
		label: "Chat Completions API",
		profiles: ["chat-completions-v1"],
		hosted: false,
	},
];

/** The app's own choices, then one for each plugin that came with a billing mode. */
export const providerChoices = (
	...modes: Parameters<typeof addedPlugins>
): readonly ProviderChoice[] => [
	...PROVIDER_CHOICES,
	...addedPlugins(...modes).flatMap(
		({ id, mode, label, profiles: [first, ...others] }): readonly ProviderChoice[] => {
			if (first === undefined) return [];
			const hosted = first !== "chat-completions-v1";
			return [{ plugin: id, mode, label, profiles: [first, ...others], hosted }];
		},
	),
];

/** An added plugin's choice is a new object on every call, so choices are compared by what they name. */
export const isSameChoice = (left: AddProviderRequest, right: AddProviderRequest): boolean =>
	left.plugin === right.plugin && left.mode === right.mode;

/** Where the usual model servers listen on the computer they run on. */
export const LOCAL_SERVERS: readonly { readonly label: string; readonly origin: string }[] = [
	{ label: "Ollama", origin: "http://127.0.0.1:11434" },
	{ label: "LM Studio", origin: "http://127.0.0.1:1234" },
	{ label: "llama.cpp", origin: "http://127.0.0.1:8080" },
	{ label: "llama.cpp, other port", origin: "http://127.0.0.1:9931" },
	{ label: "vLLM", origin: "http://127.0.0.1:8000" },
];

const PATHS: Readonly<Record<ProviderFormat, string>> = {
	json_schema: "/v1/chat/completions",
	json_object: "/v1/chat/completions",
	ollama: "/api/chat",
};

/** Only numbers count: a name can lead anywhere, whatever it says. */
const onThisComputer = ({ hostname }: URL): boolean =>
	hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(hostname);

const parse = (address: string): URL | null => (URL.canParse(address) ? new URL(address) : null);

/** Whether a program on this computer answers there. No account needs a permission for it. */
export function isLocal(address: string): boolean {
	const url = parse(address);
	return url !== null && onThisComputer(url);
}

/** Another computer gets content only with a key, and a key only over an encrypted connection. */
export function needsKey(endpoint: string): boolean {
	const url = parse(endpoint);
	return url !== null && url.protocol === "https:" && !onThisComputer(url);
}

/**
 * How a provider of this choice at this address is paid for. A server of the owner's own has a key
 * only where it needs one, and an added mode never does.
 */
export const billingMode = ({ mode }: Pick<ProviderChoice, "mode">, endpoint: string): string =>
	mode === "none" && needsKey(endpoint) ? "api-key" : mode;

export type AddressProblem = "malformed" | "path" | "name" | "unencrypted";

/** The address the hub sends drafts to, made of the server that the owner typed, or what is wrong. */
export function serverEndpoint(
	typed: string,
	format: ProviderFormat,
): { readonly endpoint: string } | { readonly problem: AddressProblem } {
	const url = parse(typed.trim());
	if (
		url === null ||
		(url.protocol !== "https:" && url.protocol !== "http:") ||
		url.username !== "" ||
		url.password !== "" ||
		/[?#]/.test(typed)
	)
		return { problem: "malformed" };
	if (url.pathname !== "/" && url.pathname !== PATHS[format]) return { problem: "path" };
	if (url.protocol === "http:" && !onThisComputer(url))
		return { problem: url.hostname === "localhost" ? "name" : "unencrypted" };
	return { endpoint: `${url.origin}${PATHS[format]}` };
}

interface AddProviderFlow {
	readonly show: (choice: ProviderChoice) => void;
	readonly offered: readonly ProviderChoice[];
}
let flow: AddProviderFlow | null = null;

/** The mounted routing screen shows the flow until it calls the returned release. */
export function mountAddProviderFlow(
	show: AddProviderFlow["show"],
	offered: AddProviderFlow["offered"] = PROVIDER_CHOICES,
): () => void {
	const mounted: AddProviderFlow = { show, offered };
	flow = mounted;
	return () => {
		if (flow === mounted) flow = null;
	};
}

/**
 * Only opens the flow. Returns false for a plugin or mode that the routing screen doesn't offer, or
 * without a routing screen.
 */
export function openAddProvider(request: AddProviderRequest): boolean {
	const choice = flow?.offered.find((known) => isSameChoice(known, request));
	if (flow === null || choice === undefined) return false;
	flow.show(choice);
	return true;
}
