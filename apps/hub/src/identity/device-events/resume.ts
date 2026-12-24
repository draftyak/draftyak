export interface ResumePosition {
	readonly epoch: number;
	readonly seq: number;
}

/**
 * How far each device has resumed. A client only moves forward, so a cursor behind its device's
 * newest one is a replay; the same cursor again is a client retrying after a dropped connection.
 */
export interface ResumePositions {
	replayed(deviceId: string, position: ResumePosition): boolean;
	advance(deviceId: string, position: ResumePosition): void;
}

/** Kept in memory, like the key that makes a cursor readable: a restart retires both. */
export function createResumePositions(): ResumePositions {
	const newest = new Map<string, ResumePosition>();
	const replayed = (deviceId: string, { epoch, seq }: ResumePosition): boolean => {
		const last = newest.get(deviceId);
		return last !== undefined && last.epoch === epoch && seq < last.seq;
	};
	return Object.freeze({
		replayed,
		advance(deviceId: string, position: ResumePosition): void {
			if (!replayed(deviceId, position)) newest.set(deviceId, position);
		},
	});
}
