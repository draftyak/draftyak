import { expect, it } from "vitest";
import { releaseCliEnvironment } from "./helpers/cli-environment.ts";

it("omits every spelling of inherited Node overrides from the test child", () => {
	const inherited = {
		NODE_OPTIONS: "--no-warnings",
		nOdE_oPtIoNs: "--trace-warnings",
		NODE_PATH: "synthetic-path",
		node_path: "synthetic-alias",
		NODE_OPTIONS_EXAMPLE: "unrelated",
		SystemRoot: "synthetic-system-root",
	};
	const original = { ...inherited };
	expect(releaseCliEnvironment(inherited)).toEqual({
		NODE_OPTIONS_EXAMPLE: "unrelated",
		SystemRoot: "synthetic-system-root",
	});
	expect(inherited).toEqual(original);
});
