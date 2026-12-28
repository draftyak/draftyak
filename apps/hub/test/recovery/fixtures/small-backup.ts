import { constants } from "node:fs";
import { copyFile } from "node:fs/promises";
import { formatRecoveryCode } from "../../../src/recovery/recovery-code.ts";
import {
	AuthorityResetFixture,
	requiredAuthorityResetBinding,
} from "../authority-reset-fixture.ts";

// Makes a small backup at the path in its argument and prints the backup's recovery code, for the
// desktop app's test with the real hub.
const file = process.argv[2];
if (file === undefined) throw new Error("no path for the backup");
const fixtures: AuthorityResetFixture[] = [];
try {
	const binding = requiredAuthorityResetBinding();
	const made = await AuthorityResetFixture.create(binding, fixtures, true, true, true);
	await copyFile(made.artifactFile, file, constants.COPYFILE_EXCL);
	process.stdout.write(formatRecoveryCode(made.recoveryCode));
} finally {
	for (const fixture of fixtures) await fixture.close();
}
