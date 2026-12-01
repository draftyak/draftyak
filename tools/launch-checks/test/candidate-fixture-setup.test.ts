import { lstat, rmdir } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { candidateFixture } from "./helpers/candidate-fixture.ts";

const fault = vi.hoisted(() => ({
	created: undefined as string | undefined,
	error: new Error("Synthetic fixture realpath failure"),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		async mkdtemp(prefix: string) {
			fault.created = await actual.mkdtemp(prefix);
			return fault.created;
		},
		async realpath(file: string) {
			if (file === fault.created) throw fault.error;
			return actual.realpath(file);
		},
	};
});

it("removes its temporary directory when locating the new fixture fails", async () => {
	try {
		await expect(candidateFixture()).rejects.toBe(fault.error);
		const created = fault.created;
		if (created === undefined) throw new Error("Fixture directory was never created");
		await expect(lstat(created)).rejects.toMatchObject({ code: "ENOENT" });
	} finally {
		const created = fault.created;
		if (created !== undefined)
			await rmdir(created).catch((error: NodeJS.ErrnoException) => {
				if (error.code !== "ENOENT") throw error;
			});
	}
});
