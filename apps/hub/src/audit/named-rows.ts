const START = 256;

// Enough to tell texts apart most of the time. Two with one hash cost a needless read.
const hashOf = (text: string): number => {
	let hash = 0x811c9dc5;
	for (let index = 0; index < text.length; index++)
		hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193);
	return hash >>> 0;
};

/**
 * Which rows of the audit log name which id with which action, 16 bytes for each name. It answers
 * with places in the log: sometimes one too many, never one too few. The rows there still have to
 * be read.
 */
export class NamedRows {
	#hashes: Uint32Array = new Uint32Array(START);
	#actions: Uint32Array = new Uint32Array(START);
	#rows: Float64Array = new Float64Array(START);
	#size = 0;
	get size(): number {
		return this.#size;
	}
	add(row: number, id: string, action: string): void {
		if (this.#size === this.#hashes.length) {
			const hashes = new Uint32Array(this.#size * 2),
				actions = new Uint32Array(this.#size * 2),
				rows = new Float64Array(this.#size * 2);
			hashes.set(this.#hashes);
			actions.set(this.#actions);
			rows.set(this.#rows);
			this.#hashes = hashes;
			this.#actions = actions;
			this.#rows = rows;
		}
		this.#hashes[this.#size] = hashOf(id);
		this.#actions[this.#size] = hashOf(action);
		this.#rows[this.#size++] = row;
	}
	/** Forgets all but the first names: the rows after them were undone. */
	keep(size: number): void {
		if (size < this.#size) this.#size = size;
	}
	/** The rows that may name the id, with one of the actions if given, among the first `size` names. */
	find(id: string, size: number, actions?: readonly string[]): number[] {
		const hashes = this.#hashes.subarray(0, Math.min(size, this.#size)),
			hash = hashOf(id),
			wanted = actions?.map(hashOf),
			found: number[] = [];
		for (let at = hashes.indexOf(hash); at !== -1; at = hashes.indexOf(hash, at + 1))
			if (!wanted || wanted.includes(this.#actions[at] as number))
				found.push(this.#rows[at] as number);
		return found;
	}
}
