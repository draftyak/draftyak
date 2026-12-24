import {
	createRecorder,
	type Destination,
	type ObserverDescriptor,
	type RecorderResult,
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

/** The table's row of a trigger in one family: the hub calls the first address allowed there. */
export function rowOf(trigger: string, index: number): string {
	return `| ${trigger} | hub | ${privacyFamilies[index]?.addresses[0]} | ${familyName(index)} |`;
}

export const table: string = [
	"# Destinations",
	"",
	"| Trigger | Caller | Host | Port | Transport | PRIVACY family |",
	"|---|---|---|---|---|---|",
	...privacyFamilies.flatMap(({ triggers }, index) =>
		triggers.map((trigger) => rowOf(trigger, index)),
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

/** Records the attempts with synthetic steps and watches every caller that the trigger needs. */
export async function record(
	trigger: string,
	attempts: readonly Attempt[],
	payload = "nothing planted",
): Promise<PrivacyCapture> {
	const plugins = privacyFamilies.flatMap((family) =>
		family.triggers.includes(trigger) ? family.plugins : [],
	);
	const callers = [...new Set(["hub", ...plugins, ...attempts.map(({ caller }) => caller)])];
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
	return privacyFamilies
		.filter(({ triggers }) => triggers.includes(trigger))
		.map(({ addresses }) => {
			const [host = "", port] = addresses[0]?.split(" | ") ?? [];
			return { caller: "hub", destination: { host, port: Number(port), transport: "tcp" } };
		});
}

/** The same run, if nobody had watched one of its callers. */
export function without(capture: PrivacyCapture, caller: string): PrivacyCapture {
	const { id } = observerFor(caller);
	const { observers, attempts, ...rest }: RecorderResult = JSON.parse(capture.result);
	return {
		...capture,
		observers: capture.observers.filter((entry) => entry.id !== id),
		result: JSON.stringify({
			...rest,
			observers: observers.filter((entry) => entry.id !== id),
			attempts: attempts.filter((entry) => entry.observerId !== id),
		}),
	};
}

export function completeCaptures(): Promise<PrivacyCapture[]> {
	return Promise.all(privacyTriggers.map((trigger) => record(trigger, attemptsOf(trigger))));
}
