import type { MockPlugin } from "@draftyak/plugin-testkit";
import { compatibleProvider } from "../../../../../packages/plugin-testkit/test/fixtures/ai-provider-compatible-http/plugin.ts";
import { messagesProvider } from "../../../../../packages/plugin-testkit/test/fixtures/ai-provider-messages-http/plugin.ts";
import { responsesProvider } from "../../../../../packages/plugin-testkit/test/fixtures/ai-provider-responses-http/plugin.ts";
import { messagesSchema } from "../../../src/plugins/broker/ai/schemas.ts";
import { chatExample } from "./chat-example.ts";
import { mailExample } from "./mail-example.ts";

/** The kit's fixtures have scoped ids; this hub runs plugins with plain ones only. */
function renamed({ manifest, entry }: MockPlugin, id: string): MockPlugin {
	return {
		manifest: { ...(manifest as Record<string, unknown>), id },
		entry: { ...entry, name: id, plugin: id },
	};
}

export type ExampleName =
	| "contract-mail"
	| "contract-chat"
	| "contract-responses"
	| "contract-messages"
	| "contract-json-schema"
	| "contract-json-object"
	| "contract-ollama";

/** The plugins that the contract cases run with, each in a process that serves the one it is named for. */
export const examples: Readonly<Record<ExampleName, MockPlugin>> = {
	"contract-mail": mailExample,
	"contract-chat": chatExample,
	"contract-responses": renamed(responsesProvider(), "contract-responses"),
	"contract-messages": renamed(messagesProvider(messagesSchema()), "contract-messages"),
	"contract-json-schema": renamed(compatibleProvider("json_schema"), "contract-json-schema"),
	"contract-json-object": renamed(compatibleProvider("json_object"), "contract-json-object"),
	"contract-ollama": renamed(compatibleProvider("ollama"), "contract-ollama"),
};
