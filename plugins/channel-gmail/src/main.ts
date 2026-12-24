import type { AccountMode } from "@draftyak/protocol/entities/common";
import { serve } from "@draftyak/sdk";
import { createGmailPlugin } from "./index.ts";

const MODES: ReadonlyMap<string | undefined, AccountMode> = new Map([
	["--account-mode=full", "full"],
	["--account-mode=read_only", "read_only"],
]);

// The host states the account's mode; a process that isn't told it serves nothing.
const [argument, ...others] = process.argv.slice(2);
const mode = others.length === 0 ? MODES.get(argument) : undefined;
if (mode === undefined) process.exitCode = 1;
else serve(createGmailPlugin(mode));
