import { afterEach, beforeEach, it } from "vitest";
import type { AuthorityResetFixture } from "../recovery/authority-reset-fixture.ts";
import { noteModule } from "./composition-helpers.ts";
import { opensEveryStore } from "./composition-load-check.ts";
import { type SessionFixture, sessionFixture } from "./session-helpers.ts";

let f: SessionFixture;
const archives: AuthorityResetFixture[] = [];
beforeEach(() => {
	f = sessionFixture("draftyak-composition-load-");
});
afterEach(async () => {
	for (const archive of archives.splice(0)) await archive.close();
	await f.remove();
});

it("one load of a module opens its backup, the restored file and the next session", async () => {
	const { composition } = noteModule(f);
	await opensEveryStore(f, archives, async () => ({ default: () => composition }));
});
