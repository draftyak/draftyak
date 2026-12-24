import { EventLog } from "../../events/log.ts";
import { WorkDatabase } from "../../jobs/database.ts";
import { assertHubSessionAdmission, type HubSession } from "../../lifecycle/session.ts";

const RUN_EVERY_MS = 60 * 60_000;

export interface EventRetention {
	close(): void;
}

/**
 * Deletes events past their seven days, at start and then every hour. Each write removes one page
 * and lets other work in before the next.
 */
export function startEventRetention(session: HubSession): EventRetention {
	assertHubSessionAdmission(session);
	const database = new WorkDatabase(session.store);
	const log = new EventLog(database, Date.now);
	let timer: ReturnType<typeof setTimeout> | undefined;
	let closed = false;
	const schedule = (delay: number): void => {
		timer = setTimeout(run, delay);
		timer.unref();
	};
	const run = (): void => {
		if (closed) return;
		try {
			assertHubSessionAdmission(session);
		} catch {
			return;
		}
		let more = false;
		try {
			more = database.write((scope) => log.purge(scope)).more;
		} catch {
			// Nothing was deleted; the next run tries again.
		}
		schedule(more ? 0 : RUN_EVERY_MS);
	};
	schedule(0);
	return Object.freeze({
		close(): void {
			closed = true;
			clearTimeout(timer);
		},
	});
}
