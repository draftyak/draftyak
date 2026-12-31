const START = 256;

// Enough to tell ids apart most of the time. Two ids with one hash cost a needless read.
const hashOf = (id: string): number => {
	let hash = 0x811c9dc5;
	for (let index = 0; index < id.length; index++)
		hash = Math.imul(hash ^ id.charCodeAt(index), 0x01000193);
	return hash >>> 0;
};

/**
 * Which rows of the audit log name which id, twelve bytes for each name. It answers with places in
 * the log: sometimes one too many, never one too few. The rows there still have to be read.
 */
export class NamedRows {
	#hashes: Uint32Array = new Uint32Array(START);
	#rows: Float64Array = new Float64Array(START);
	#size = 0;
	get size(): number {
		return this.#size;
	}
	add(row: number, id: string): void {
		if (this.#size === this.#hashes.length) {
			const hashes = new Uint32Array(this.#size * 2),
				rows = new Float64Array(this.#size * 2);
			hashes.set(this.#hashes);
			rows.set(this.#rows);
			this.#hashes = hashes;
			this.#rows = rows;
		}
		this.#hashes[this.#size] = hashOf(id);
		this.#rows[this.#size++] = row;
	}
	/** Forgets all but the first names: the rows after them were undone. */
	keep(size: number): void {
		if (size < this.#size) this.#size = size;
	}
	/** The rows that may name the id, among the first `size` names. */
	find(id: string, size: number): number[] {
		const hashes = this.#hashes.subarray(0, Math.min(size, this.#size)),
			hash = hashOf(id),
			found: number[] = [];
		for (let at = hashes.indexOf(hash); at !== -1; at = hashes.indexOf(hash, at + 1))
			found.push(this.#rows[at] as number);
		return found;
	}
}
