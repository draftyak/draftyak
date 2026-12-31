import { serve } from "@draftyak/sdk";
import { type ExampleName, examples } from "./examples.ts";

if (process.permission?.has("net") !== false)
	throw new Error("DYTEST example plugins require a process without network");
serve(examples[process.env.DRAFTYAK_PLUGIN_ID as ExampleName].entry);
