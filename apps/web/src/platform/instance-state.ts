import type { paths } from "@draftyak/client";
import { parseStrict } from "@draftyak/protocol/jcs";
import { Ulid } from "@draftyak/protocol/scalars";
import type { SpaPlatform } from "./spa-platform.ts";

const ROUTE: keyof paths = "/api/v1/ai/instances/{instanceId}/state";
/** The hub's own limit for this answer. */
const STATE_BYTES = 4096;

/** Reads what the hub shows of one AI instance. Whoever asked checks the answer's form. */
export function instanceStateReader(
	platform: Pick<SpaPlatform, "fetch">,
	baseUrl: URL,
): (instanceId: string, signal: AbortSignal) => Promise<unknown> {
	return async (instanceId, signal) => {
		// Encoding wouldn't keep an id like ".." inside its own path segment.
		if (!Ulid.safeParse(instanceId).success) throw new Error("State unavailable");
		const path = ROUTE.replace("{instanceId}", instanceId);
		const response = await platform.fetch(new Request(new URL(path, baseUrl), { signal }));
		const body = new Uint8Array(await response.arrayBuffer());
		if (response.status !== 200 || body.byteLength > STATE_BYTES)
			throw new Error("State unavailable");
		return parseStrict(body);
	};
}
