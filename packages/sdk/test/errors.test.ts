import { TOOL_ERROR_META_KEY } from "@draftyak/protocol/tool-v1";
import { expect, it } from "vitest";
import { PluginError, pluginErrorResult } from "../src/errors.ts";

it("preserves an explicit zero retry delay in both error envelopes", () => {
	const data = { code: "RATE_LIMITED", retryAfterMs: 0 } as const;
	const error = new PluginError(data.code, { retryAfterMs: data.retryAfterMs });
	const content = [{ type: "text", text: JSON.stringify(data) }];

	expect(pluginErrorResult(error)).toEqual({
		isError: true,
		structuredContent: data,
		content,
	});
	expect(pluginErrorResult(error, "tool")).toEqual({
		isError: true,
		_meta: { [TOOL_ERROR_META_KEY]: data },
		content,
	});
});
