export class CliRefusal extends Error {
	constructor() {
		super("Command refused.");
	}
}

export function diagnostic(): void {
	try {
		const stderr = process.stderr;
		const ignore = (): void => {};
		stderr.once("error", ignore);
		stderr.write("Command refused.\n", (error) => {
			// A failed write emits "error" after this callback; unhandled, it replaces the exit code.
			if (!error) stderr.off("error", ignore);
		});
	} catch {
		// The exit code still reports refusal when the diagnostic stream is unavailable.
	}
}
