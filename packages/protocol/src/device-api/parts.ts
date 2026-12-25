import * as z from "zod";
import { BASE64URL, fromBase64Url } from "../scalars.ts";

/** Every part of a delivered file but its last holds exactly this many bytes. */
export const PART_BYTES = 524_288;
/** The bytes of one part: `PART_BYTES` are 699,051 characters of unpadded base64url. */
export const PartData: z.ZodString = z.string().max(699_051).regex(BASE64URL);
/** Whether `data` is exactly the part at `offset` of a file this long. At its end that is no bytes. */
export function isPart(data: string, offset: number, byteLength: number): boolean {
	const left = byteLength - offset;
	return (
		(left === 0 || (left > 0 && offset % PART_BYTES === 0)) &&
		fromBase64Url(data)?.byteLength === Math.min(left, PART_BYTES)
	);
}
