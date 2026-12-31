// The reader limits, ported from plugins/ai-responses-api/src/runner.ts.
export const MAX_WIRE_BYTES: number = 8 * 1024 * 1024;
export const MAX_RECORD_BYTES: number = 2 * 1024 * 1024;
export const MAX_EVENT_BYTES: number = 1792 * 1024;
export const MAX_WIRE_RECORDS = 16_384;
export const MAX_WIRE_EVENTS = 8_192;
export const MAX_WIRE_READS = 65_536;
export const MAX_FORWARDED_BYTES: number = 16 * 1024;
export const MAX_ERROR_BYTES: number = 64 * 1024;
// The plan's list holds about 63 KB for each model, so the ported 1 MiB would end it at 16 models.
export const MAX_METADATA_BYTES: number = 8 * 1024 * 1024;
export const CONSUMER_TIMEOUT_MS = 30_000;

// The plain-object test, ported from plugins/ai-responses-api/src/shared.ts.
export const record = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
