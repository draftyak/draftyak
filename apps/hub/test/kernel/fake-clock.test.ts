import { expect, it } from "vitest";
import { FakeClock } from "./fake-clock.ts";

it("aborts a fake wait even when another listener stops dispatch on the supplied signal", async () => {
	const controller = new AbortController();
	controller.signal.addEventListener("abort", (event) => event.stopImmediatePropagation(), {
		once: true,
	});
	const clock = new FakeClock();
	const result = clock.after(10, controller.signal);
	const assertion = expect(result).rejects.toMatchObject({ name: "AbortError" });

	controller.abort();
	clock.advance(10);

	await assertion;
	expect(clock.last()).toMatchObject({ signal: controller.signal, state: "aborted" });
	expect(clock.pending()).toEqual([]);
});
