import { TOOL_ERROR_META_KEY } from "@draftyak/protocol/tool-v1";
import { expect, it } from "vitest";
import { PluginError, pluginErrorResult } from "../src/errors.ts";

it("uses the explicit PluginError code even when the options carry a different code", () => {
	const options = { code: "TRANSIENT", retryAfterMs: 250, detail: "Try later" };
	const error = new PluginError("RATE_LIMITED", options);
	const result = { code: "RATE_LIMITED", retryAfterMs: 250, detail: "Try later" };
	const content = [{ type: "text", text: JSON.stringify(result) }];
	expect(error.message).toBe(result.code);
	expect(error.result).toEqual(result);
	expect(pluginErrorResult(error)).toEqual({ isError: true, structuredContent: result, content });
	expect(pluginErrorResult(error, "tool")).toEqual({
		isError: true,
		_meta: { [TOOL_ERROR_META_KEY]: result },
		content,
	});
});
