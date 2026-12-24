import { randomBytes } from "node:crypto";
import { type ClaimStamp, snapshotClaimStamp } from "@draftyak/mime";

/** The Message-ID, boundaries and whole-second Date of one claim. None comes from the message. */
export function createClaimStamp(nowMs: number): ClaimStamp {
	return snapshotClaimStamp({
		// Short enough that the header is never folded.
		messageId: `<${randomBytes(20).toString("hex")}@draftyak.invalid>`,
		dateMs: Math.floor(nowMs / 1_000) * 1_000,
		mimeBoundary: randomBytes(24).toString("hex"),
		// The prefix is no hex digit, so the two boundaries never match.
		uploadBoundary: `u_${randomBytes(24).toString("hex")}`,
	});
}
