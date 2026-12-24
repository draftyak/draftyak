import {
	createRecorder,
	type Destination,
	type ObserverDescriptor,
} from "@draftyak/egress-recorder";
import { type PrivacyCapture, privacyFamilies, privacyTriggers } from "../../src/privacy.ts";

export interface Attempt {
	readonly caller: string;
	readonly destination: Destination;
	readonly outcome?: "succeeded" | "refused" | "failed";
}

export function familyName(index: number): string {
	return privacyFamilies[index]?.row.split("|")[1]?.trim() ?? "";
}

export const policy: string = [
	"# Privacy",
	"",
	"| Destination | Trigger | Information received |",
	"| --- | --- | --- |",
	...privacyFamilies.map(({ row }) => row),
	"",
].join("\n");

/** Each trigger with an address of its own per family, all of them called by the hub. */
export const expected: readonly { readonly trigger: string; readonly destination: Destination }[] =
	privacyFamilies.flatMap(({ triggers }, index) =>
		triggers.map((trigger) => ({
			trigger,
			destination: { host: `${trigger}-${index}.example`, port: 443, transport: "tcp" },
		})),
	);

export const table: string = [
	"# Destinations",
	"",
	"| Trigger | Caller | Host | Port | Transport | PRIVACY family |",
	"|---|---|---|---|---|---|",
	...privacyFamilies.flatMap(({ triggers }, index) =>
		triggers.map(
			(trigger) =>
				`| ${trigger} | hub | ${trigger}-${index}.example | 443 | tcp | ${familyName(index)} |`,
		),
	),
	"",
	"Text below the table.",
	"",
].join("\n");

export function observerFor(caller: string): ObserverDescriptor {
	return {
		id: `${caller}-point`,
		caller: { kind: caller === "hub" ? "hub" : "plugin", instanceId: caller },
	};
}

const canary = Buffer.from("fixture canary");

/** Records the attempts with synthetic steps, one observer per caller, each with a clean canary. */
export async function record(
	trigger: string,
	attempts: readonly Attempt[],
	payload = "nothing planted",
): Promise<PrivacyCapture> {
	const callers = [...new Set(["hub", ...attempts.map(({ caller }) => caller)])];
	const observers = callers.map(observerFor);
	const recorder = createRecorder({ profile: "test", observers });
	for (const [index, caller] of callers.entries()) {
		const observer = recorder.observer(observers[index]?.id ?? "");
		for (const { destination, outcome } of attempts.filter((entry) => entry.caller === caller))
			await observer.observe(destination, {
				policy: () => outcome !== "refused",
				resolve: () => undefined,
				connect: () => {
					if (outcome === "failed") throw new Error("fixture");
				},
			});
		await observer.scanCanary(canary, [Buffer.from(payload)]);
		observer.complete();
	}
	return { trigger, observers, result: recorder.finish() };
}

/** What a perfect run of one trigger attempts. */
export function attemptsOf(trigger: string): Attempt[] {
	return expected
		.filter((entry) => entry.trigger === trigger)
		.map(({ destination }) => ({ caller: "hub", destination }));
}

export function completeCaptures(): Promise<PrivacyCapture[]> {
	return Promise.all(privacyTriggers.map((trigger) => record(trigger, attemptsOf(trigger))));
}
