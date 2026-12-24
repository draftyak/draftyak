import { expect, it } from "vitest";
import { pinnedNodeVersions } from "./helpers/native-host-inputs.ts";

it.each([
	{ minimum: "26.5.1", bundled: "26.12.0", versions: ["26.5.1", "26.12.0"] },
	{ minimum: "26.13.1", bundled: "26.13.1", versions: ["26.13.1"] },
])("loads each pinned Node once for $minimum and $bundled", ({ minimum, bundled, versions }) => {
	expect(pinnedNodeVersions({ minimum, bundled })).toEqual(versions);
});
