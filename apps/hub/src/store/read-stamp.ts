import type { SqlReader } from "./store.ts";

export interface ReadStamp {
	readonly owner: object;
	readonly revision: number;
	readonly dataVersion: number;
	readonly totalChanges: number;
	readonly schemaVersion: number;
}
const readers = new WeakMap<SqlReader, () => ReadStamp>();
const endings = new WeakMap<SqlReader, (() => void)[]>();

// Only the native facade registers a live reader; arbitrary readers cannot reuse a checkpoint.
export const bindReadStamp = (reader: SqlReader, read: () => ReadStamp): void => {
	readers.set(reader, read);
	endings.set(reader, []);
};
/** `committed` is false for a write whose transaction was rolled back. */
export const releaseReadStamp = (reader: SqlReader, committed: boolean): void => {
	const works = endings.get(reader) ?? [];
	readers.delete(reader);
	endings.delete(reader);
	if (committed) for (const work of works) work();
};
export const isStoreReader = (reader: SqlReader): boolean => readers.has(reader);
/** Runs the work once a live reader's scope ends, but never after a rollback. It must not throw. */
export const afterScope = (reader: SqlReader, work: () => void): void => {
	endings.get(reader)?.push(work);
};
export const readStamp = (reader: SqlReader): ReadStamp | undefined => readers.get(reader)?.();
export const sameReadStamp = (left: ReadStamp | undefined, right: ReadStamp | undefined): boolean =>
	left !== undefined &&
	right !== undefined &&
	left.owner === right.owner &&
	left.revision === right.revision &&
	left.dataVersion === right.dataVersion &&
	left.totalChanges === right.totalChanges &&
	left.schemaVersion === right.schemaVersion;
