import { expect, test, vi } from "vitest";
import { runDoctor } from "../doctor.ts";

vi.mock("../node-version.ts", () => ({
	loadNodePolicy: () => ({ minimum: "99.0.0", classify: () => "unsupported" }),
}));

test.each(["available", "unavailable"])(
	"returns exit 2 after a report write fails with the diagnostic sink %s",
	async (sink) => {
		const diagnostics: string[] = [];
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
			diagnostics.push(String(chunk));
			if (sink === "unavailable") throw new Error("DYTEST diagnostic sink unavailable");
			return true;
		});
		const report = vi.fn(() => {
			throw new Error("DYTEST report sink unavailable");
		});

		let exit: number;
		try {
			exit = await runDoctor([], report);
		} finally {
			stderr.mockRestore();
		}
		expect(exit).toBe(2);
		expect(report).toHaveBeenCalledTimes(1);
		expect(diagnostics).toEqual(["Doctor runtime policy or implementation is unavailable.\n"]);
	},
);
