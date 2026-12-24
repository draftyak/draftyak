import { crc32, deflateRawSync, gzipSync, zstdCompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { CAPS, type Caps, unpack } from "../src/unpack.ts";
import {
	afterData,
	gzipOver,
	noise,
	paxData,
	pdf,
	pdfPage,
	sealed,
	type TarHeader,
	tar,
	tarEntry,
	tarHeader,
	textPdf,
	zeroBlocks,
	zip,
	zstdOver,
} from "./archives.ts";

const MARK = "hidden-marker";
const text = `ok\n${MARK}\n`;

const refused = (label: string, detail: string): string =>
	`can't decompress ${label} (${detail}) to scan it; keep it out of the repository`;

// The parts that the marker turns up in, and why the rest wasn't read.
function read(bytes: Buffer, caps: Caps = CAPS): { found: string[]; problem?: string } {
	const { parts, problem } = unpack(bytes, caps);
	const found = parts.filter((part) => part.bytes.includes(MARK)).map((part) => part.label);
	return problem === undefined ? { found } : { found, problem };
}

const endOf = (archive: Buffer): number => archive.length - 22;
const centralOf = (archive: Buffer): number => archive.readUInt32LE(endOf(archive) + 16);

function edited(archive: Buffer, change: (copy: Buffer) => void): Buffer {
	const copy = Buffer.from(archive);
	change(copy);
	return copy;
}

// A zip of one deflated entry whose data, as given, may not be a whole deflate stream.
function deflated(data: Uint8Array): Buffer {
	return edited(zip([{ name: "a.txt", data, method: 0 }]), (copy) => {
		copy.writeUInt16LE(8, 8);
		copy.writeUInt16LE(8, centralOf(copy) + 10);
	});
}

// A pre-POSIX tar header with bytes after its fields that bring its signed sum down to `sum`.
function lowered(header: Buffer, sum: number): Buffer {
	return edited(header, (copy) => {
		let over = Number.parseInt(copy.toString("latin1", 148, 154), 8) - sum;
		for (let at = 257; over > 0; at++) {
			copy.writeInt8(-Math.min(over, 128), at);
			over -= 128;
		}
	});
}

describe("a zip archive", () => {
	const good = zip([{ name: "a.txt", data: text }]);
	const end = endOf(good);
	const central = centralOf(good);
	const stub = Buffer.concat([Buffer.from("MZ"), noise(100)]);
	// An entry that stores another zip's entry, 100 bytes in, and that zip's listing, with its local
	// header at `at`.
	const inner = zip([{ name: "b.txt", data: text }]);
	const lead = text.padEnd(100, "x");
	const holder = {
		name: "a.txt",
		data: Buffer.concat([Buffer.from(lead), inner.subarray(0, centralOf(inner))]),
		method: 0,
	};
	const listed = (at: number): Buffer =>
		edited(inner.subarray(centralOf(inner), endOf(inner)), (copy) => copy.writeUInt32LE(at, 42));
	const held = 30 + holder.name.length + lead.length;
	// A zip of that entry after other data. Its offset leads to its listing, and its size to `before`
	// bytes before the other zip's, in that listing's comment, with `after` after it.
	const twofold = (before: number, after = ""): Buffer => {
		const whole = Buffer.concat([stub, zip([holder])]);
		const comment = Buffer.concat([
			listed(stub.length + held - (end - central)),
			Buffer.from(after),
		]);
		return edited(
			Buffer.concat([whole.subarray(0, endOf(whole)), comment, whole.subarray(endOf(whole))]),
			(copy) => {
				const own = stub.length + centralOf(copy);
				copy.writeUInt16LE(comment.length, own + 32);
				copy.writeUInt32LE(stub.length, own + 42);
				copy.writeUInt32LE(comment.length + before, endOf(copy) + 12);
				copy.writeUInt32LE(own, endOf(copy) + 16);
			},
		);
	};

	it("fails as zip64, with a damaged central directory or entry, cut off, or read past its end", () => {
		const long = edited(
			zip([
				{ name: "a.txt", data: text },
				{ name: "b.txt", data: text },
			]),
			(copy) => copy.writeUInt16LE(0xfff0, centralOf(copy) + 28),
		);
		// What zip64 readers look for just before an end record, and follow to another listing.
		const locator = Buffer.alloc(20);
		locator.writeUInt32LE(0x07064b50, 0);
		locator.writeUInt32LE(1, 16);
		const located = Buffer.concat([good.subarray(0, end), locator, good.subarray(end)]);
		const counted = afterData(stub, good, true);
		// A zip64 end record that names the listing at `offset`.
		const record = (offset: number): Buffer => {
			const wide = Buffer.alloc(56);
			wide.writeUInt32LE(0x06064b50, 0);
			wide.writeBigUInt64LE(44n, 4);
			wide.writeBigUInt64LE(1n, 24);
			wide.writeBigUInt64LE(1n, 32);
			wide.writeBigUInt64LE(BigInt(end - central), 40);
			wide.writeBigUInt64LE(BigInt(offset), 48);
			return wide;
		};
		const cases: [string, Buffer, string][] = [
			...[4, 6, 8, 10].map((at): [string, Buffer, string] => [
				`0xFFFF at byte ${at} of its end record`,
				edited(good, (copy) => copy.writeUInt16LE(0xffff, end + at)),
				"zip64",
			]),
			...[12, 16].map((at): [string, Buffer, string] => [
				`0xFFFFFFFF at byte ${at} of its end record`,
				edited(good, (copy) => copy.writeUInt32LE(0xffffffff, end + at)),
				"zip64",
			]),
			[
				"0xFFFF in an end record in its comment",
				zip(
					[{ name: "a.txt", data: text }],
					Buffer.concat([
						edited(zip([]), (copy) => copy.writeUInt16LE(0xffff, 4)),
						Buffer.from("x"),
					]),
				),
				"zip64",
			],
			[
				"a zip64 end record in its comment, after one that names no listing",
				zip([{ name: "a.txt", data: text }], Buffer.concat([record(5), record(central)])),
				"zip64",
			],
			["a zip64 locator before its end record", located, "zip64"],
			[
				"the same with an end record in its comment",
				edited(Buffer.concat([located, zip([]), Buffer.from("x")]), (copy) =>
					copy.writeUInt16LE(23, located.length - 2),
				),
				"zip64",
			],
			[
				"a zip64 locator in its listing's comment",
				edited(located, (copy) => {
					copy.writeUInt16LE(locator.length, central + 32);
					copy.writeUInt32LE(end + locator.length - central, end + locator.length + 12);
				}),
				"zip64",
			],
			[
				"a zip64 locator before an end record in its comment",
				zip([{ name: "a.txt", data: text }], Buffer.concat([locator, zip([]), Buffer.from("x")])),
				"zip64",
			],
			[
				"a zip64 archive after other data",
				Buffer.concat([
					noise(64),
					edited(located, (copy) => copy.writeUInt32LE(0xffffffff, end + locator.length + 16)),
				]),
				"zip64",
			],
			...[stub.length, 0].map((data): [string, Buffer, string] => [
				`the same with its locator out of place, and offsets that count ${data} bytes of the data`,
				Buffer.concat([
					stub,
					good.subarray(0, end),
					record(data + central),
					locator,
					Buffer.from("x"),
					good.subarray(end),
				]),
				"zip64",
			]),
			[
				"other data before its end record",
				Buffer.concat([good.subarray(0, end), Buffer.from("more"), good.subarray(end)]),
				"data between its central directory and end record",
			],
			[
				"an end record's signature before its end record, after other data",
				Buffer.concat([
					counted.subarray(0, -22),
					counted.subarray(-22, -18),
					counted.subarray(-22),
				]),
				"data between its central directory and end record",
			],
			[
				"other data after the listing that its size leads to",
				twofold(0, "more"),
				"data between its central directory and end record",
			],
			["its first bytes cut off", good.subarray(10), "damaged central directory"],
			[
				"offsets 10 too high",
				edited(good, (copy) => {
					copy.writeUInt32LE(10, central + 42);
					copy.writeUInt32LE(central + 10, end + 16);
				}),
				"damaged central directory",
			],
			["another count", edited(good, (copy) => copy.writeUInt16LE(2, end + 8)), "two entry counts"],
			[
				"another count than none, and a listing in its comment",
				edited(zip([], good.subarray(0, end)), (copy) => {
					copy.writeUInt16LE(1, 8);
					copy.writeUInt32LE(22 + central, 16);
				}),
				"two entry counts",
			],
			[
				"a central directory at offset 3, of size 1",
				edited(good, (copy) => {
					copy.writeUInt32LE(3, end + 16);
					copy.writeUInt32LE(1, end + 12);
				}),
				"damaged central directory",
			],
			[
				"a count one higher than it lists",
				edited(good, (copy) => {
					copy.writeUInt16LE(2, end + 8);
					copy.writeUInt16LE(2, end + 10);
				}),
				"damaged central directory",
			],
			[
				"a local header at offset 5",
				edited(good, (copy) => copy.writeUInt32LE(5, central + 42)),
				"damaged entry 1",
			],
			[
				"a compressed size of the whole file",
				edited(good, (copy) => {
					copy.writeUInt32LE(copy.length, 18);
					copy.writeUInt32LE(copy.length, central + 20);
				}),
				"entry 1 is cut off",
			],
			["a name that runs past the end", long, "damaged"],
			[
				"a name that runs past its end record",
				edited(good, (copy) => copy.writeUInt16LE(0xfff0, central + 28)),
				"damaged central directory",
			],
		];
		for (const [name, bytes, detail] of cases) {
			expect(read(bytes), name).toEqual({ found: [], problem: refused("the zip archive", detail) });
		}
	});

	it("fails where its local headers and listing differ, as streaming readers would read it otherwise", () => {
		const two = zip([
			{ name: "a.txt", data: "ok\n" },
			{ name: "b.txt", data: text },
		]);
		const listing = 46 + "a.txt".length;
		// The second entry's listing dropped, its local header left in place.
		const unlisted = edited(
			Buffer.concat([two.subarray(0, centralOf(two) + listing), two.subarray(endOf(two))]),
			(copy) => {
				copy.writeUInt16LE(1, endOf(copy) + 8);
				copy.writeUInt16LE(1, endOf(copy) + 10);
				copy.writeUInt32LE(listing, endOf(copy) + 12);
			},
		);
		const counted = edited(two, (copy) => {
			copy.writeUInt16LE(1, endOf(copy) + 8);
			copy.writeUInt16LE(1, endOf(copy) + 10);
		});
		// Entries of a.txt, h.txt, b.txt and, after other data, c.txt; a listing of the last two; and in
		// its comment one of all but h.txt.
		const packed = ["a.txt", "h.txt", "b.txt", "c.txt"].map((name) => zip([{ name, data: text }]));
		const starts = [0, 1, 2, 3].map((index) => 2 + index * central + (index === 3 ? 4 : 0));
		const listings = (indexes: number[], offset: number, comment: number): Buffer =>
			Buffer.concat([
				...indexes.map((index) =>
					edited((packed[index] as Buffer).subarray(central, end), (copy) =>
						copy.writeUInt32LE(starts[index] as number, 42),
					),
				),
				edited(good.subarray(end), (copy) => {
					copy.writeUInt16LE(indexes.length, 8);
					copy.writeUInt16LE(indexes.length, 10);
					copy.writeUInt32LE(indexes.length * listing, 12);
					copy.writeUInt32LE(offset, 16);
					copy.writeUInt16LE(comment, 20);
				}),
			]);
		const locals = packed.map((archive) => archive.subarray(0, central));
		const spread = Buffer.concat([
			Buffer.from("MZ"),
			...locals.slice(0, 3),
			Buffer.from("more"),
			...locals.slice(3),
		]);
		const second = spread.length + 2 * listing + 22;
		const comment = Buffer.concat([listings([0, 2, 3], second, 0), Buffer.from("x")]);
		const differs = "entry 1's local header doesn't match its listing";
		const cases: [string, Buffer, string][] = [
			[
				"a listed method 0 over a local 8",
				edited(good, (copy) => copy.writeUInt16LE(0, central + 10)),
				differs,
			],
			["other local flags", edited(good, (copy) => copy.writeUInt16LE(0x0800, 6)), differs],
			[
				"another local size",
				edited(good, (copy) => copy.writeUInt32LE(copy.readUInt32LE(22) + 1, 22)),
				differs,
			],
			[
				"another local compressed size",
				edited(good, (copy) => copy.writeUInt32LE(copy.readUInt32LE(18) - 1, 18)),
				differs,
			],
			["no local sizes", edited(good, (copy) => copy.fill(0, 18, 26)), differs],
			["a local entry it doesn't list", unlisted, "an entry it doesn't list"],
			[
				"a local entry that a listing in its comment leaves out",
				zip([{ name: "c.txt", data: "ok\n" }], Buffer.concat([unlisted, Buffer.from("x")])),
				"an entry it doesn't list",
			],
			[
				"a local entry before the first it lists",
				Buffer.concat([zip([{ name: "x.txt", data: text }]).subarray(0, 30 + 5), good]),
				"an entry it doesn't list",
			],
			...["PK00", "PK\u0007\b"].map((mark): [string, Buffer, string] => [
				`a local entry before the first it lists, after a split archive's mark ${JSON.stringify(mark)}`,
				Buffer.concat([
					Buffer.from(mark),
					zip([{ name: "x.txt", data: text }]).subarray(0, 30 + 5),
					good,
				]),
				"an entry it doesn't list",
			]),
			[
				"a local entry between two that are listed in another order",
				Buffer.concat([spread, listings([3, 2, 0], spread.length, 0)]),
				"an entry it doesn't list",
			],
			[
				"a local entry between two that only a second listing has",
				Buffer.concat([spread, listings([2, 3], spread.length, comment.length), comment]),
				"an entry it doesn't list",
			],
			["two listings under a count of 1", counted, "more entries than its end record counts"],
		];
		for (const [name, bytes, detail] of cases) {
			expect(read(bytes), name).toEqual({ found: [], problem: refused("the zip archive", detail) });
		}
	});

	it("may start with a split archive's mark, and then needs its end record too", () => {
		for (const mark of ["PK00", "PK\u0007\b"]) {
			const name = JSON.stringify(mark);
			expect(read(Buffer.concat([Buffer.from(mark), good])), name).toEqual({
				found: ["zip entry 1"],
			});
			expect(read(Buffer.concat([Buffer.from(mark), good.subarray(0, central)])), name).toEqual({
				found: [],
				problem: refused("the zip archive", "no end record at its end"),
			});
			expect(read(Buffer.from(`${mark}12,a text\n`)), name).toEqual({ found: [] });
		}
	});

	it("inflates each entry to the end of its data, and no further", () => {
		const packed = deflateRawSync(text);
		expect(read(deflated(packed))).toEqual({ found: ["zip entry 1"] });
		const more = deflated(Buffer.concat([packed, Buffer.from("PK\u0003\u0004 more")]));
		const problem = refused("zip entry 1", "data after its deflate stream");
		expect(read(more)).toEqual({ found: [], problem });
		// Sizes short of the deflate stream: a lenient read would take what they hold.
		const cut = deflated(packed.subarray(0, -3));
		expect(read(cut)).toEqual({
			found: [],
			problem: refused("zip entry 1", "unexpected end of file"),
		});
	});

	it("is read by a second end record in its comment, and after a count-0 end record at its start", () => {
		// The inner zip's end record ends a byte early, so the outer one ends the file.
		const comment = Buffer.concat([zip([{ name: "b.txt", data: text }]), Buffer.from("x")]);
		expect(read(zip([{ name: "a.txt", data: "ok\n" }], comment))).toEqual({
			found: ["zip entry 2"],
		});
		expect(read(zip([], comment))).toEqual({ found: ["zip entry 1"] });
	});

	it("is found after other data wherever its end record is, and fails unless that ends the file", () => {
		const commented = zip([{ name: "a.txt", data: text }], Buffer.alloc(0xffff, "x"));
		expect(read(Buffer.concat([stub, commented]))).toEqual({ found: ["zip entry 1"] });
		const problem = refused("the zip archive", "no end record at its end");
		for (const more of [1, 0x10000, 0x40000]) {
			const bytes = Buffer.concat([stub, good, Buffer.alloc(more, "x")]);
			expect(read(bytes), `${more} bytes after it`).toEqual({ found: [], problem });
		}
	});

	it("fails where an end record names a listing after it, or its size leads to before one", () => {
		// The two zips' entries, then their listings, the other one in the comment.
		const whole = zip([holder]);
		const own = edited(zip([holder], Buffer.concat([listed(held), Buffer.from("x")])), (copy) => {
			// Its offsets are as much too high as the size, which still leads to its own listing, corrects.
			copy.writeUInt32LE(whole.length - centralOf(whole), centralOf(whole) + 42);
			copy.writeUInt32LE(whole.length, endOf(whole) + 16);
		});
		const second = edited(inner.subarray(endOf(inner)), (copy) =>
			copy.writeUInt32LE(whole.length + copy.length, 16),
		);
		const cases: [string, Buffer][] = [
			["in its comment", own],
			[
				"after a second end record in its comment",
				zip([holder], Buffer.concat([second, listed(held), Buffer.from("x")])),
			],
			...[1, 7, 40].map((by): [string, Buffer] => [
				`a size ${by} too high after other data`,
				edited(Buffer.concat([stub, good]), (copy) =>
					copy.writeUInt32LE(end - central + by, endOf(copy) + 12),
				),
			]),
			["a size that leads to a byte before a second listing", twofold(1)],
		];
		const problem = refused("the zip archive", "damaged central directory");
		for (const [name, bytes] of cases) expect(read(bytes), name).toEqual({ found: [], problem });
	});

	it("is read by every central directory that its end records may name, by offset and by size", () => {
		// Two archives with their listings at the same offset, one in the other's comment.
		const stored = (data: string): Buffer => zip([{ name: "a.txt", data, method: 0 }]);
		const comment = Buffer.concat([stored(text), Buffer.from("x")]);
		const alike = zip([{ name: "a.txt", data: "x".repeat(text.length), method: 0 }], comment);
		// One listing, which a second end record finds with every offset 40 bytes further on: from the
		// start of the file, and from a local header in that entry's data.
		const entry = stored("x".repeat(60));
		const local = entry.subarray(0, 35);
		const last = text.padStart(60, "x");
		const shifted = Buffer.concat([local, Buffer.alloc(5, "x"), local, Buffer.from(last)]);
		const offset = shifted.length;
		const record = (size: number, at: number, rest: number): Buffer =>
			edited(entry.subarray(endOf(entry)), (copy) => {
				copy.writeUInt32LE(size, 12);
				copy.writeUInt32LE(at, 16);
				copy.writeUInt16LE(rest, 20);
			});
		const ends = [record(51, offset, 23), record(51 + 22, offset - 40, 0), Buffer.from("x")];
		const cases: [string, Buffer, string[]][] = [
			["two before one end record", twofold(0), ["zip entry 1", "zip entry 2"]],
			[
				"one that its size leads past, to before the file",
				edited(good, (copy) => copy.writeUInt32LE(end + copy.length - central + 5, end + 12)),
				["zip entry 1"],
			],
			["one in its comment at the same offset", alike, ["zip entry 2"]],
			[
				"one at two offsets",
				Buffer.concat([shifted, entry.subarray(centralOf(entry), endOf(entry)), ...ends]),
				["zip entry 2"],
			],
		];
		for (const [name, bytes, found] of cases) expect(read(bytes), name).toEqual({ found });
	});

	it("fails where an entry that isn't deflated, or holds nothing, is listed in two sizes", () => {
		const listed = (data: string, method: number, length: number): Buffer =>
			edited(zip([{ name: "a.txt", data, method: 0 }]), (copy) => {
				copy.writeUInt16LE(method, 8);
				copy.writeUInt16LE(method, centralOf(copy) + 10);
				copy.writeUInt32LE(length, 22);
				copy.writeUInt32LE(length, centralOf(copy) + 24);
			});
		const problem = refused("zip entry 1", "two sizes");
		expect(read(listed("ok\n", 0, 4))).toEqual({ found: [], problem });
		expect(read(listed("", 8, 4))).toEqual({ found: [], problem });
	});

	it("is read with its sizes after each entry's data, as streaming writers put them", () => {
		const archive = zip([
			{ name: "a.xml", data: "<a/>", descriptor: true },
			{ name: "b.xml", data: text, descriptor: true },
			{ name: "c.xml", data: "", method: 0, descriptor: true },
			{ name: "d.xml", data: text, method: 0, descriptor: true },
			// Its deflate stream stores the mark of such sizes as it is.
			{
				name: "e.bin",
				data: Buffer.concat([noise(1000), Buffer.from("PK\u0007\b")]),
				descriptor: true,
			},
		]);
		expect(read(archive)).toEqual({ found: ["zip entry 2", "zip entry 4"] });
		// The local header may hold them as well, or only one of them.
		for (const [from, to] of [
			[0, 8],
			[0, 4],
			[4, 8],
		] as const) {
			const told = edited(archive, (copy) =>
				archive.copy(copy, 18 + from, centralOf(archive) + 20 + from, centralOf(archive) + 20 + to),
			);
			expect(read(told), `${from}`).toEqual({ found: ["zip entry 2", "zip entry 4"] });
		}
		// Without such sizes, stored data may hold their mark.
		const before = zip([{ name: "a.txt", data: `PK\u0007\b${text}`, method: 0 }]);
		expect(read(before)).toEqual({ found: ["zip entry 1"] });
	});

	it("fails where such an entry has a zip64 field, by which readers take its sizes for longer ones", () => {
		const field = (id: number, size: number, more: Buffer = Buffer.alloc(0)): Buffer => {
			const head = Buffer.alloc(4);
			head.writeUInt16LE(id, 0);
			head.writeUInt16LE(size, 2);
			return Buffer.concat([head, more]);
		};
		// The field is the end of the entry's name, cut off it in the local header.
		const extended = (extra: Buffer, descriptor: boolean): Buffer =>
			edited(
				zip([{ name: `a.txt${extra.toString("latin1")}`, data: text, descriptor }]),
				(copy) => {
					copy.writeUInt16LE("a.txt".length, 26);
					copy.writeUInt16LE(extra.length, 28);
				},
			);
		const problem = refused("the zip archive", "zip64");
		const found = ["zip entry 1"];
		const long = [
			field(1, 0),
			field(1, 16, Buffer.alloc(16)),
			field(0x7e, 2, Buffer.concat([Buffer.alloc(2), field(1, 0)])),
		];
		for (const extra of long) {
			expect(read(extended(extra, true)), extra.toString("hex")).toEqual({ found: [], problem });
			expect(read(extended(extra, false)), extra.toString("hex")).toEqual({ found });
		}
		const others = [
			field(0x7e, 4, field(1, 0)),
			field(0x101, 0),
			field(0x7e, 1, field(1, 0)),
			field(0x7e, 9, field(1, 0)),
			field(0x7e, 0, Buffer.from([1, 0, 0])),
		];
		for (const extra of others) {
			expect(read(extended(extra, true)), extra.toString("hex")).toEqual({ found });
		}
	});

	it("fails where the sizes that follow an entry's data aren't the listed ones", () => {
		const first = zip([{ name: "a.txt", data: "ok\n" }]);
		const local = centralOf(first);
		const gzip = gzipSync(text);
		const late = (data: string | Uint8Array, method = 8, size?: number): Buffer =>
			edited(
				zip([
					{ name: "a.txt", data: "ok\n" },
					{ name: "b.gz", data, method, descriptor: true },
				]),
				(copy) => {
					if (size === undefined) return;
					const listing = centralOf(copy) + 46 + "a.txt".length;
					copy.writeUInt32LE(size, listing + 20);
					copy.writeUInt32LE(size, listing + 24);
				},
			);
		const own = (archive: Buffer): Buffer =>
			edited(archive, (copy) => {
				copy.writeUInt32LE(gzip.length, local + 18);
				copy.writeUInt32LE(gzip.length, local + 22);
			});
		// The second entry with another CRC, after its data and in its listing.
		const recorded = (archive: Buffer): Buffer =>
			edited(archive, (copy) => {
				copy.writeUInt32LE(1, centralOf(copy) - 12);
				copy.writeUInt32LE(1, centralOf(copy) + 46 + "a.txt".length + 16);
			});
		const follow = "entry 2's sizes don't follow its data as listed";
		const cases: [string, Buffer, string][] = [
			["deflated, listed as empty", late(text, 8, 0), follow],
			["stored, listed as empty", late(gzip, 0, 0), follow],
			["stored, listed as shorter", late(gzip, 0, 2), follow],
			[
				"stored, listed as empty, its size in the local header",
				own(late(gzip, 0, 0)),
				"entry 2's local header doesn't match its listing",
			],
			[
				"stored, listed as shorter, its size in the local header",
				own(late(gzip, 0, 2)),
				"entry 2's local header doesn't match its listing",
			],
			...[18, 22].map((at): [string, Buffer, string] => [
				`another size at byte ${at} of the local header, and none beside it`,
				edited(late(text), (copy) => copy.writeUInt32LE(1, local + at)),
				"entry 2's local header doesn't match its listing",
			]),
			[
				"another CRC after it",
				edited(late(text), (copy) => copy.writeUInt32LE(crc32("other"), centralOf(copy) - 12)),
				follow,
			],
			[
				"another mark before them",
				edited(late(text), (copy) => copy.write("PK\u0007\u0007", centralOf(copy) - 16)),
				follow,
			],
			[
				"none after it",
				zip([
					{ name: "a.txt", data: "ok\n" },
					{ name: "b.txt", data: text, flags: 8 },
				]),
				follow,
			],
			[
				"stored, with a mark like theirs in the data",
				late("ok PK\u0007\b ok", 0),
				"entry 2's stored data holds the mark of its sizes",
			],
			[
				"stored, with another CRC after it and listed",
				recorded(late(text, 0)),
				"entry 2's stored data doesn't match its CRC",
			],
		];
		for (const [name, bytes, detail] of cases) {
			expect(read(bytes), name).toEqual({ found: [], problem: refused("the zip archive", detail) });
		}
		// Deflated data ends by itself.
		expect(read(recorded(late(text)))).toEqual({ found: ["zip entry 2"] });
	});

	it("fails where an entry runs into the central directory, or is in it", () => {
		const problem = refused("the zip archive", "entries that share data");
		const two = zip([
			{ name: "a.txt", data: "ok\n" },
			{ name: "b.txt", data: "ok\n", method: 0 },
		]);
		const local = centralOf(zip([{ name: "a.txt", data: "ok\n" }]));
		const listing = centralOf(two) + 46 + "a.txt".length;
		// The second entry's size, `more` bytes past its data.
		const longer = (more: number): Buffer =>
			edited(two, (copy) => {
				for (const at of [local + 18, listing + 20]) {
					copy.writeUInt32LE("ok\n".length + more, at);
					copy.writeUInt32LE("ok\n".length + more, at + 4);
				}
			});
		expect(read(longer(0))).toEqual({ found: [] });
		expect(read(longer(1))).toEqual({ found: [], problem });
		expect(read(longer(endOf(two) - centralOf(two)))).toEqual({ found: [], problem });
		// The directory's first 12 bytes are at once the entry's CRC and sizes.
		const data = Buffer.concat([Buffer.from([1, 15, 0, 240, 255]), Buffer.from("x".repeat(15))]);
		const one = edited(deflated(data), (copy) => {
			const at = centralOf(copy);
			copy.writeUInt16LE(8, 6);
			copy.writeUInt16LE(0, at + 6);
			copy.writeUInt16LE(8, at + 8);
			copy.copy(copy, at + 16, at, at + 12);
			copy.copy(copy, 18, at + 4, at + 12);
		});
		const at = centralOf(one);
		const run = edited(
			Buffer.concat([one.subarray(0, at), Buffer.from("PK\u0007\b"), one.subarray(at)]),
			(copy) => copy.writeUInt32LE(at + 4, endOf(copy) + 16),
		);
		expect(run.readUInt32LE(at + 4 + 20)).toBe(data.length);
		expect(read(run)).toEqual({ found: [], problem });
		// The second entry is the comment in the first one's listing.
		const comment = two.subarray(local, centralOf(two));
		const inside = edited(
			Buffer.concat([
				two.subarray(0, local),
				two.subarray(centralOf(two), listing),
				comment,
				two.subarray(listing),
			]),
			(copy) => {
				const own = local + listing - centralOf(two);
				copy.writeUInt16LE(comment.length, local + 32);
				copy.writeUInt32LE(own, own + comment.length + 42);
				copy.writeUInt32LE(endOf(copy) - local, endOf(copy) + 12);
				copy.writeUInt32LE(local, endOf(copy) + 16);
			},
		);
		expect(read(inside)).toEqual({ found: [], problem });
	});

	it("fails where an entry starts in the sizes that follow another one's data", () => {
		// The second local header, up to its time, is at once the first entry's CRC and sizes.
		const second = zip([{ name: "b.txt", data: text }]);
		const data = Buffer.concat([Buffer.from([1, 15, 0, 240, 255]), Buffer.from("x".repeat(15))]);
		const one = edited(deflated(data), (copy) => {
			const listing = centralOf(copy);
			copy.writeUInt16LE(8, 6);
			copy.writeUInt16LE(8, listing + 8);
			second.copy(copy, listing + 16, 0, 12);
			second.copy(copy, 18, 4, 12);
		});
		const split = centralOf(one);
		const at = split + 4;
		const listings = Buffer.concat([
			one.subarray(split, endOf(one)),
			edited(second.subarray(centralOf(second), endOf(second)), (copy) =>
				copy.writeUInt32LE(at, 42),
			),
		]);
		const front = Buffer.concat([
			one.subarray(0, split),
			Buffer.from("PK\u0007\b"),
			second.subarray(0, centralOf(second)),
		]);
		const tail = edited(one.subarray(endOf(one)), (copy) => {
			copy.writeUInt16LE(2, 8);
			copy.writeUInt16LE(2, 10);
			copy.writeUInt32LE(listings.length, 12);
			copy.writeUInt32LE(front.length, 16);
		});
		expect(read(Buffer.concat([front, listings, tail]))).toEqual({
			found: [],
			problem: refused("the zip archive", "entries that share data"),
		});
	});

	it("has an entry named .pdf read as one, though all text, stored or deflated", () => {
		for (const method of [0, 8]) {
			const archive = zip([{ name: "docs/report.pdf", data: textPdf(MARK), method }]);
			expect(read(archive), `method ${method}`).toEqual({ found: ["PDF stream 1 in zip entry 1"] });
		}
	});

	it("fails where listings that overlap add up past what the content may expand to", () => {
		const entries = Array.from({ length: 200 }, (_, index) => ({
			name: `${index}`,
			data: "",
			method: 0,
		}));
		const archive = zip(entries);
		const start = centralOf(archive);
		// End records in the comment, each naming the listing from a later entry on.
		const records: Buffer[] = [];
		let at = start;
		for (let index = 0; index < entries.length; index++) {
			const record = Buffer.alloc(22);
			record.writeUInt32LE(0x06054b50, 0);
			record.writeUInt16LE(entries.length - index, 8);
			record.writeUInt16LE(entries.length - index, 10);
			record.writeUInt32LE(endOf(archive) - at, 12);
			record.writeUInt32LE(at, 16);
			records.push(record);
			at += 46 + archive.readUInt16LE(at + 28);
		}
		// A byte after them, so that the archive's own end record ends the file.
		const commented = (count: number): Buffer =>
			zip(entries, Buffer.concat([...records.slice(-count), Buffer.from("x")]));
		const caps: Caps = { ...CAPS, ratio: 4, min: 0 };
		expect(read(commented(199), caps).problem).toMatch(
			/^takes over 0\.1 MiB of archive listings and PDF data to unpack, too much to scan;/,
		);
		expect(read(commented(20), caps)).toEqual({ found: [] });
	});

	it("has the gap before its listings looked through once, however many end records share it", () => {
		const single = zip([{ name: "a.txt", data: "", method: 0 }]);
		const listing = single.subarray(centralOf(single), endOf(single));
		// Each end record names a listing of its own, all of them 16 MiB after the one entry they list.
		// The last listing's comes first and ends the file, the others in its comment.
		const gap = Buffer.alloc(2 ** 24);
		const start = centralOf(single) + gap.length;
		const record = (index: number, comment: number): Buffer =>
			edited(single.subarray(endOf(single)), (copy) => {
				copy.writeUInt32LE(start + index * (listing.length + 1), 16);
				copy.writeUInt16LE(comment, 20);
			});
		const others = Array.from({ length: 2900 }, (_, index) => index);
		const bytes = Buffer.concat([
			single.subarray(0, centralOf(single)),
			gap,
			...others.flatMap(() => [listing, Buffer.alloc(1)]),
			listing,
			record(others.length, 22 * others.length + 1),
			...others.map((index) => record(index, 0)),
			Buffer.from("x"),
		]);
		const started = process.cpuUsage();
		expect(read(bytes)).toEqual({ found: [] });
		const used = process.cpuUsage(started);
		// Looked through for each, it takes seconds.
		expect((used.user + used.system) / 1000).toBeLessThan(1500);
	});

	it("has the data and extra fields that its listings share counted for each of them", () => {
		// `count` listings of the same entries, all with their sizes after their data: each with an end
		// record of its own, the last listing's first, the others in its comment.
		const shared = (entries: number, extra: number, size: number, count: number): Buffer => {
			// Each extra field, of empty records, is the end of the entry's name, cut off it in the local
			// header and in the listing.
			const long = zip(
				Array.from({ length: entries }, () => ({
					name: `a${"\0".repeat(extra)}`,
					data: Buffer.alloc(size, "x"),
					method: 0,
					descriptor: true,
				})),
			);
			const step = 30 + 1 + extra + size + 16;
			const front = edited(long.subarray(0, entries * step), (copy) => {
				for (let at = 0; at < copy.length; at += step) {
					copy.writeUInt16LE(1, at + 26);
					copy.writeUInt16LE(extra, at + 28);
				}
			});
			const listing = Buffer.concat(
				Array.from({ length: entries }, (_, index) => {
					const at = centralOf(long) + index * (46 + 1 + extra);
					return edited(long.subarray(at, at + 47), (copy) => copy.writeUInt16LE(1, 28));
				}),
			);
			const record = (index: number, comment: number): Buffer =>
				edited(long.subarray(endOf(long)), (copy) => {
					copy.writeUInt32LE(listing.length, 12);
					copy.writeUInt32LE(front.length + index * (listing.length + 1), 16);
					copy.writeUInt16LE(comment, 20);
				});
			const others = Array.from({ length: count - 1 }, (_, index) => index);
			return Buffer.concat([
				front,
				...others.flatMap(() => [listing, Buffer.alloc(1)]),
				listing,
				record(others.length, 22 * others.length + 1),
				...others.map((index) => record(index, 0)),
				Buffer.from("x"),
			]);
		};
		for (const [name, bytes] of [
			["data", shared(1, 0, 15_000_000, 2900)],
			["extra fields", shared(240, 65_532, 0, 1000)],
		] as const) {
			const started = process.cpuUsage();
			expect(read(bytes).problem, name).toMatch(/^takes over 64 MiB of archive listings/);
			const used = process.cpuUsage(started);
			// Looked through for each, they take seconds.
			expect((used.user + used.system) / 1000, name).toBeLessThan(1500);
		}
		// Each for one listing, they stay inside it.
		expect(read(shared(1, 0, 15_000_000, 1))).toEqual({ found: [] });
		expect(read(shared(240, 65_532, 0, 1))).toEqual({ found: [] });
	});
});

describe("gzip and zstd streams", () => {
	it("are read member by member and frame by frame, NUL padding and skippable frames included", () => {
		const skippable = Buffer.from([0x5f, 0x2a, 0x4d, 0x18, 4, 0, 0, 0, 1, 2, 3, 4]);
		const cases: [string, Buffer, string][] = [
			["two gzip members", Buffer.concat([gzipSync("ok\n"), gzipSync(text)]), "the gzip stream"],
			[
				"gzip members after NUL padding",
				Buffer.concat([gzipSync("ok\n"), Buffer.alloc(512), gzipSync(text)]),
				"the gzip stream",
			],
			[
				"NUL padding at the end",
				Buffer.concat([gzipSync(text), Buffer.alloc(512)]),
				"the gzip stream",
			],
			[
				"a skippable frame first",
				Buffer.concat([skippable, zstdCompressSync(text)]),
				"the zstd stream",
			],
			[
				"zstd frames around a skippable one",
				Buffer.concat([zstdCompressSync("ok\n"), skippable, zstdCompressSync(text)]),
				"the zstd stream",
			],
		];
		for (const [name, bytes, label] of cases) expect(read(bytes), name).toEqual({ found: [label] });
	});

	it("fail with a zip in a field or frame that their readers pass over", () => {
		const archive = zip([{ name: "a.txt", data: text }]);
		const over = (make: (blocks: Buffer) => Buffer): Buffer =>
			make(Buffer.concat([Buffer.alloc(12), archive]));
		const zipped = refused("the gzip stream", "a zip archive in its extra field");
		const skipped = refused("the zstd stream", "a zip archive in a skippable frame");
		const cases: [string, Buffer, string][] = [
			["in the first gzip member", over(gzipOver), zipped],
			[
				"in a later gzip member, far into its field and after another end record's mark",
				Buffer.concat([
					gzipSync("PK\u0005\u0006", { level: 0 }),
					gzipOver(Buffer.concat([Buffer.alloc(312), archive])),
				]),
				zipped,
			],
			["in the first zstd frame", over(zstdOver), skipped],
			[
				"in a frame after another skippable one, and after what looks like one in it",
				Buffer.concat([
					zstdOver(Buffer.alloc(12)),
					zstdOver(
						Buffer.concat([Buffer.alloc(8), zstdOver(Buffer.alloc(12)).subarray(0, 12), archive]),
					),
				]),
				skipped,
			],
			[
				"in a gzip stream in a tar",
				tar([{ name: "a", data: over(gzipOver) }]),
				refused("the gzip stream in tar entry 1", "a zip archive in its extra field"),
			],
		];
		for (const [name, bytes, problem] of cases)
			expect(read(bytes), name).toEqual({ found: [], problem });
	});

	it("are read past a gzip header's fields, and with a zip that they hold as it is", () => {
		const start = Buffer.from([0x1f, 0x8b, 8, 4 | 8 | 16 | 2, 0, 0, 0, 0, 0, 0xff, 3, 0]);
		const header = Buffer.concat([start, Buffer.from("abca name\0a comment\0")]);
		const sum = Buffer.alloc(2);
		sum.writeUInt16LE(crc32(header) & 0xffff);
		const archive = zip([{ name: "a.txt", data: text, method: 0 }]);
		for (const data of [text, archive]) {
			const found =
				data === text ? ["the gzip stream"] : ["the gzip stream", "zip entry 1 in the gzip stream"];
			const stream = Buffer.concat([header, sum, gzipSync(data, { level: 0 }).subarray(10)]);
			expect(read(stream)).toEqual({ found });
		}
		// A zstd frame of one raw block, with the end of a skippable frame's magic before the zip, and an
		// empty skippable frame after it.
		const block = Buffer.concat([Buffer.from([1, 0x2a, 0x4d, 0x18, 255, 255, 0, 0]), archive]);
		const size = block.length * 8 + 1;
		const frame = [0x28, 0xb5, 0x2f, 0xfd, 0x20, block.length, size & 255, size >> 8, 0];
		const last = Buffer.from([0x50, 0x2a, 0x4d, 0x18, 0, 0, 0, 0]);
		expect(read(Buffer.concat([Buffer.from(frame), block, last]))).toEqual({
			found: ["the zstd stream", "zip entry 1 in the zstd stream"],
		});
	});

	it("fail with other data after them, or cut off", () => {
		const cases: [string, Buffer, string, string][] = [
			[
				"gzip, NUL padding and more",
				Buffer.concat([gzipSync(text), Buffer.alloc(8), Buffer.from("more")]),
				"the gzip stream",
				"other data after it",
			],
			[
				"zstd, junk and another frame",
				Buffer.concat([zstdCompressSync("ok\n"), Buffer.from("junk"), zstdCompressSync(text)]),
				"the zstd stream",
				"other data after it",
			],
			["gzip cut off", gzipSync(text).subarray(0, -6), "the gzip stream", "unexpected end of file"],
			[
				"a deflated zip entry cut off",
				deflated(deflateRawSync(text).subarray(0, -2)),
				"zip entry 1",
				"unexpected end of file",
			],
		];
		for (const [name, bytes, label, detail] of cases) {
			expect(read(bytes), name).toEqual({ found: [], problem: refused(label, detail) });
		}
	});

	it("are read with a zip appended, as a PDF is", () => {
		const appended = zip([{ name: "a.txt", data: text }]);
		const cases: [string, Buffer][] = [
			["gzip", gzipSync("ok\n")],
			["gzip with NUL padding", Buffer.concat([gzipSync("ok\n"), Buffer.alloc(4)])],
			["zstd", zstdCompressSync("ok\n")],
			["a tar", tar([{ name: "a.txt", data: "ok\n" }])],
			["a PDF", pdf("ok")],
		];
		for (const [name, first] of cases) {
			expect(read(Buffer.concat([first, appended])), name).toEqual({ found: ["zip entry 1"] });
		}
		const between = Buffer.concat([
			gzipSync("ok\n"),
			Buffer.alloc(4),
			Buffer.from("more"),
			appended,
		]);
		expect(read(between)).toEqual({
			found: [],
			problem: refused("the gzip stream", "other data after it"),
		});
	});

	it("are read as a tar as well where a block is a header, and fail unless it is the first", () => {
		for (const over of [gzipOver, zstdOver]) {
			// The rest of the stream is the tar's last entry.
			const rest = over(Buffer.alloc(512)).length - 512;
			const bytes = over(
				Buffer.concat([
					tarHeader("", 0),
					tarEntry("b.gz", gzipSync(text)),
					tarHeader("rest", rest),
				]),
			);
			sealed(bytes.subarray(0, 512));
			expect(read(bytes), over.name).toEqual({ found: ["the gzip stream in tar entry 2"] });
			const later = over(Buffer.concat([Buffer.alloc(512), tarEntry("b.gz", gzipSync(text))]));
			expect(read(later), `${over.name}, a header later`).toEqual({
				found: [],
				problem: refused("the tar archive", "a damaged header at byte 0"),
			});
		}
	});
});

describe("a tar archive", () => {
	const packed = gzipSync(text);
	const close = Buffer.alloc(1024);
	const entry = tarEntry("a.gz", packed);
	const inGzip = (index: number): string[] => [`the gzip stream in tar entry ${index}`];

	it("has every entry with data opened: pax sizes and paths, GNU long names, base-256 sizes, V7 headers, any type", () => {
		// A PDF in UTF-8, which only its name makes one.
		const report = textPdf(MARK);
		const base256 = Buffer.alloc(12);
		base256[0] = 0x80;
		base256.writeUInt32BE(packed.length, 8);
		const padding = Buffer.alloc(512 - packed.length);
		const cases: [string, Buffer, string[]][] = [
			[
				"a pax size",
				Buffer.concat([
					tarEntry("PaxHeaders/a.gz", paxData({ size: `${packed.length}` }), { type: "x" }),
					tarHeader("a.gz", 0),
					packed,
					padding,
					close,
				]),
				inGzip(1),
			],
			[
				"a pax size in a Solaris header",
				Buffer.concat([
					tarEntry("PaxHeaders/a.gz", paxData({ size: `${packed.length}` }), { type: "X" }),
					tarHeader("a.gz", 0),
					packed,
					padding,
					close,
				]),
				inGzip(1),
			],
			[
				"a pax path",
				Buffer.concat([
					tarEntry("PaxHeaders/report", paxData({ path: "docs/report.pdf" }), { type: "x" }),
					tarEntry("docs/report.txt", report),
					close,
				]),
				["PDF stream 1 in tar entry 1"],
			],
			[
				"a GNU long name",
				Buffer.concat([
					tarEntry("././@LongLink", "docs/report.pdf\0", { type: "L" }),
					tarEntry("docs/report.txt", report),
					close,
				]),
				["PDF stream 1 in tar entry 1"],
			],
			[
				"a base-256 size",
				Buffer.concat([tarHeader("a.gz", 0, { sizeField: base256 }), packed, padding, close]),
				inGzip(1),
			],
			[
				"a V7 header",
				Buffer.concat([tarEntry("a.gz", packed, { ustar: false }), close]),
				inGzip(1),
			],
			[
				"a checksum of signed bytes",
				Buffer.concat([tarEntry("café.gz", packed, { ustar: false, signed: true }), close]),
				inGzip(1),
			],
			[
				"a checksum after spaces",
				Buffer.concat([
					tarEntry("a.gz", packed, { sumField: (digits) => `  ${digits.slice(2)} \0` }),
					close,
				]),
				inGzip(1),
			],
			[
				"a checksum of 8 digits",
				Buffer.concat([
					tarEntry("a.gz", packed, { ustar: false, sumField: (digits) => `00${digits}` }),
					close,
				]),
				inGzip(1),
			],
			["type Z", Buffer.concat([tarEntry("a.gz", packed, { type: "Z" }), close]), inGzip(1)],
			["type NUL", Buffer.concat([tarEntry("a.gz", packed, { type: "\0" }), close]), inGzip(1)],
			["type 7", Buffer.concat([tarEntry("a.gz", packed, { type: "7" }), close]), inGzip(1)],
			[
				"after directories, links, devices, a FIFO and metadata",
				Buffer.concat([
					tarEntry("pax_global_header", paxData({ comment: "0123abcd" }), { type: "g" }),
					tarEntry("dir/", "", { type: "5" }),
					tarEntry("hard", "", { type: "1" }),
					tarEntry("soft", "", { type: "2" }),
					tarEntry("char", "", { type: "3" }),
					tarEntry("block", "", { type: "4" }),
					tarEntry("fifo", "", { type: "6" }),
					tarEntry("././@LongLink", "target\0", { type: "K" }),
					entry,
					close,
				]),
				inGzip(1),
			],
			[
				"after zero blocks",
				Buffer.concat([tarEntry("a.txt", "ok\n"), close, entry, close]),
				inGzip(2),
			],
			[
				"after a zero block at its start",
				Buffer.concat([Buffer.alloc(512), entry, close]),
				inGzip(1),
			],
			[
				"in a tar in it",
				tar([{ name: "a.tar", data: tar([{ name: "a.gz", data: packed }]) }]),
				["the gzip stream in tar entry 1 in tar entry 1"],
			],
			[
				"in a zip in it",
				tar([{ name: "a.zip", data: zip([{ name: "a.txt", data: text }]) }]),
				["zip entry 1 in tar entry 1"],
			],
		];
		for (const [name, bytes, found] of cases) expect(read(bytes), name).toEqual({ found });
	});

	it("fails on a block that isn't a header, data cut off, laid out otherwise, or in a type that holds none", () => {
		const first = tarEntry("a.txt", "ok\n");
		const padding = Buffer.alloc(512 - packed.length);
		// The first header with a byte of its name changed, so its checksum fails.
		const damaged = edited(first, (copy) => copy.writeUInt8(0x62, 0));
		// A zip that holds the entry in its comment, on a block boundary.
		const bare = zip([{ name: "a.txt", data: "ok\n" }]);
		const pad = Buffer.alloc((512 - (bare.length % 512)) % 512);
		const sized = tarEntry("PaxHeaders/a.gz", paxData({ size: `${packed.length}` }), { type: "x" });
		const cases: [string, Buffer, string][] = [
			[
				"a garbage block before an entry",
				Buffer.concat([first, noise(512), entry, close]),
				"a damaged header at byte 1024",
			],
			[
				"a garbage block first",
				Buffer.concat([noise(512), entry, close]),
				"a damaged header at byte 0",
			],
			[
				"a first header whose checksum fails",
				Buffer.concat([damaged, entry, close]),
				"a damaged header at byte 0",
			],
			[
				"a zip before an entry",
				zip([{ name: "a.txt", data: "ok\n" }], Buffer.concat([pad, entry, close])),
				"a damaged header at byte 0",
			],
			[
				"a garbage block after the end",
				Buffer.concat([entry, close, noise(512)]),
				`a damaged header at byte ${entry.length + 1024}`,
			],
			[
				"an entry cut off",
				Buffer.concat([first, entry]).subarray(0, first.length + 512 + 10),
				`an entry cut off at byte ${first.length}`,
			],
			["a partial block", Buffer.concat([entry, close, noise(100)]), "a partial block at its end"],
			[
				"a GNU sparse entry",
				Buffer.concat([tarEntry("a.gz", packed, { type: "S" }), close]),
				"a sparse entry",
			],
			[
				"a multi-volume entry",
				Buffer.concat([tarEntry("a.gz", packed, { type: "M" }), close]),
				"an entry from another volume",
			],
			[
				"a pax sparse entry",
				Buffer.concat([
					tarEntry(
						"PaxHeaders/a.gz",
						paxData({ "GNU.sparse.major": "1", "GNU.sparse.minor": "0" }),
						{
							type: "x",
						},
					),
					entry,
					close,
				]),
				"a sparse entry",
			],
			[
				"a symbolic link with data",
				Buffer.concat([tarEntry("soft", packed, { type: "2" }), close]),
				"a type 2 entry that holds data",
			],
			[
				"a pax record longer than its header",
				Buffer.concat([tarEntry("PaxHeaders/a.gz", "99 size=1\n", { type: "x" }), entry, close]),
				"a damaged pax header",
			],
			[
				"a pax record that doesn't end its line",
				Buffer.concat([tarEntry("PaxHeaders/a.gz", "8 a=b\nxx", { type: "x" }), entry, close]),
				"a damaged pax header",
			],
			[
				"a pax record without a value",
				Buffer.concat([tarEntry("PaxHeaders/a.gz", "6 abc\n", { type: "x" }), entry, close]),
				"a damaged pax header",
			],
			[
				"a pax size for every entry",
				Buffer.concat([
					tarEntry("pax_global_header", paxData({ size: "0" }), { type: "g" }),
					entry,
					close,
				]),
				"a damaged pax header",
			],
			[
				"a size that isn't a number",
				Buffer.concat([tarHeader("a.gz", 0, { sizeField: Buffer.from("12x45678901\0") }), close]),
				"a damaged size at byte 0",
			],
			[
				"a size with more after it",
				Buffer.concat([tarHeader("a.gz", 0, { sizeField: Buffer.from("0000000003\0x") }), close]),
				"a damaged size at byte 0",
			],
			[
				"a size that isn't a number, under a signed checksum of 8",
				Buffer.concat([
					sealed(
						lowered(
							tarHeader("a.gz", 0, { ustar: false, sizeField: Buffer.from("12x45678901\0") }),
							8,
						),
						{ signed: true },
					),
					close,
				]),
				"a damaged size at byte 0",
			],
			[
				"a pax size over one that isn't a number",
				Buffer.concat([
					sized,
					tarHeader("a.gz", 0, { sizeField: Buffer.from("x".repeat(12)) }),
					packed,
					padding,
					close,
				]),
				`a damaged size at byte ${sized.length}`,
			],
			[
				"a pax size over another",
				Buffer.concat([
					tarEntry("PaxHeaders/a.gz", paxData({ size: "0" }), { type: "x" }),
					entry,
					close,
				]),
				"two sizes at byte 1024",
			],
			[
				"two pax headers for an entry",
				Buffer.concat([
					sized,
					tarEntry("PaxHeaders/a.gz", paxData({ comment: "ok" }), { type: "x" }),
					entry,
					close,
				]),
				"a pax header without its entry",
			],
			[
				"zeros after a pax header",
				Buffer.concat([sized, Buffer.alloc(512), entry, close]),
				"a pax header without its entry",
			],
			["a pax header last", Buffer.concat([first, sized]), "a pax header without its entry"],
			[
				"a header in a long name",
				Buffer.concat([
					tarEntry("././@LongLink", Buffer.concat([Buffer.alloc(512, "a"), entry]), { type: "L" }),
					first,
					close,
				]),
				"a header in the data at byte 512",
			],
			[
				"a header from inside an entry's data to the end of its last block",
				Buffer.concat([tarHeader("a/", 812), Buffer.alloc(512, "x"), tarHeader("b", 0), close]),
				"a header in the data at byte 512",
			],
			[
				"the same after a tar in its data",
				Buffer.concat([tarHeader("a/", 612), tarHeader("b", 0), tarHeader("", 0), close]),
				"a header in the data at byte 512",
			],
			[
				"an entry in the zip after it",
				Buffer.concat([
					first,
					zip([
						// Its data starts 31 bytes in, so that the entry starts a block.
						{ name: "b", data: Buffer.concat([Buffer.alloc(512 - 31), entry]), method: 0 },
					]),
				]),
				"more headers after its end",
			],
		];
		for (const [name, bytes, detail] of cases) {
			expect(read(bytes), name).toEqual({ found: [], problem: refused("the tar archive", detail) });
		}
	});

	it("fails with a zip that zip readers find in none of its entries, or where their scans don't look", () => {
		const archive = zip([{ name: "a.txt", data: text }]);
		const padded = tarEntry("a.txt", "x");
		archive.copy(padded, 513);
		// Its two parts, each after a byte: the end record names the listing by its place in the tar.
		const parts = [archive.subarray(0, endOf(archive)), archive.subarray(endOf(archive))].map(
			(part) => Buffer.concat([Buffer.from("x"), part]),
		) as [Buffer, Buffer];
		parts[1].writeUInt32LE(512 + 1 + centralOf(archive), 1 + 16);
		// Its end record runs on into the padding.
		const cut = tarEntry("a.bin", Buffer.concat([Buffer.from("x"), archive.subarray(0, -10)]));
		archive.copy(cut, 513);
		// A zip after other data in the second entry, whose offset is the place of the first one's listing.
		const other = Buffer.concat([noise(1000), zip([{ name: "b.txt", data: "ok\n" }])]);
		const listing = other.length - 22 - other.readUInt32LE(other.length - 10);
		other.writeUInt32LE(parts[1].readUInt32LE(1 + 16), other.length - 6);
		other.writeUInt32LE(1000 - listing + other.readUInt32LE(other.length - 6), listing + 42);
		const cases: [string, Buffer][] = [
			["in an entry's padding", Buffer.concat([padded, tarEntry("b.txt", "ok\n"), close])],
			[
				"in an entry's padding, after a zero block",
				Buffer.concat([Buffer.alloc(512), padded, close]),
			],
			["in an entry and its padding", Buffer.concat([cut, close])],
			[
				"in an entry, at the offset of a zip in another",
				Buffer.concat([tarEntry("a.bin", parts[0]), tarEntry("b.bin", other), close]),
			],
			[
				"in two entries",
				Buffer.concat([tarEntry("a.bin", parts[0]), tarEntry("b.bin", parts[1]), close]),
			],
		];
		const problem = refused("the zip archive", "no end record at its end");
		for (const [name, bytes] of cases) expect(read(bytes), name).toEqual({ found: [], problem });
	});

	it("fails with a header that only some readers take, or none, as its first", () => {
		const v7 = (sumField: (digits: string) => string): Buffer =>
			tarEntry("a.gz", packed, { ustar: false, sumField });
		const sumOf = (header: Buffer): number =>
			Number.parseInt(header.toString("latin1", 148, 154), 8);
		const plain = tarEntry("a.gz", packed, { type: "\0", ustar: false });
		const blank = (header: Buffer, by: string): Buffer => lowered(header, 0).fill(by, 148, 156);
		// The same with its size in another form.
		const octal = packed.length.toString(8);
		const sized = (sizeField: Buffer, header: TarHeader = { signed: true }): Buffer =>
			Buffer.concat([
				tarHeader("a.gz", 0, { type: "\0", ustar: false, sizeField, ...header }),
				plain.subarray(512),
			]);
		const base256 = Buffer.alloc(12);
		base256[0] = 0x80;
		base256[11] = packed.length;
		const cases: [string, Buffer][] = [
			["a NUL before its checksum", v7((digits) => `\0${digits}\0`)],
			["white space around its checksum", v7((digits) => `\t${digits}\n`)],
			["a plus sign before its checksum", v7((digits) => `+${digits}\0`)],
			["more after its checksum", v7((digits) => `${digits}\0x`)],
			["another character after its checksum", v7((digits) => `0${digits}x`)],
			[
				"another after its size as well",
				sized(Buffer.from(`${octal}x`), { sumField: (digits) => `0${digits}x` }),
			],
			[
				// Its name is changed so that the sum's last digit is its type, 0.
				"a checksum that goes on past its field",
				edited(tarEntry("a.gz", packed, { ustar: false }), (copy) => {
					const up = 8 - (sumOf(copy) % 8);
					copy.writeUInt8(copy.readUInt8(0) + up, 0);
					copy.write(((sumOf(copy) + up) / 8).toString(8).padStart(8, "0"), 148);
				}),
			],
			[
				"a checksum in base 256",
				edited(plain, (copy) => {
					const sum = sumOf(copy);
					copy.fill(0, 148, 156);
					copy.writeUInt8(0x80, 148);
					copy.writeUInt16BE(sum, 154);
				}),
			],
			["a blank checksum, where its signed bytes add up to 0", blank(plain, " ")],
			[
				"the same with a NUL before other digits",
				edited(lowered(plain, 0), (copy) => copy.write("\u00001234567", 148)),
			],
			["the same with its size after a NUL", blank(sized(Buffer.from(`\0 ${octal}\0`)), "\0")],
			["the same with a size in base 256", blank(sized(base256), "\0")],
			["the same with a size in base 64", blank(sized(Buffer.from("+AAAAAAAAAl\0")), "\0")],
			[
				"a checksum after a minus sign, where its signed bytes add up to it",
				edited(lowered(plain, -512), (copy) => copy.write("-1000\0\0\0", 148)),
			],
			[
				"the same in base 256",
				edited(lowered(plain, -512), (copy) => copy.writeBigInt64BE(-512n, 148)),
			],
			["the wrong checksum", edited(entry, (copy) => copy.writeUInt8(0x62, 0))],
			["the wrong checksum, from GNU tar", edited(entry, (copy) => copy.write("ustar  \0", 257))],
		];
		const problem = refused("the tar archive", "a damaged header at byte 0");
		for (const [name, header] of cases) {
			expect(read(Buffer.concat([header, close])), name).toEqual({ found: [], problem });
		}
	});

	it("isn't seen in text whose digits are a block's checksum, unless something in it is packed", () => {
		// Lines of digits, with that of the first block after a 0 and before a 9.
		const digits = Buffer.from(`${"1234567".repeat(11)}89\n`.repeat(64));
		const block = edited(digits, (copy) => {
			const header = copy.subarray(0, 512);
			sealed(header, { sumField: (sum) => `0${sum}9` });
		});
		expect(read(block)).toEqual({ found: [] });
		const problem = refused("the tar archive", "a damaged header at byte 0");
		const v7: TarHeader = { ustar: false, sumField: (sum) => `0${sum}x` };
		const packedText = [
			["a PDF", tarEntry("a.pdf", textPdf(MARK), v7)],
			["a zip's entry", tarEntry("a.zip", "PK\u0003\u0004", v7)],
			["other bytes", tarEntry("a.bin", Buffer.from([0xff]), v7)],
		] as const;
		for (const [name, bytes] of packedText) {
			expect(read(Buffer.concat([bytes, close])), name).toEqual({ found: [], problem });
		}
		expect(read(Buffer.concat([tarEntry("a.txt", "ok\n", v7), close]))).toEqual({ found: [] });
		// Of text too, one with a plain checksum or a magic is seen.
		const summed = tarEntry("a.txt", "ok\n", { ustar: false, sizeField: Buffer.from("8") });
		const marked = edited(tarEntry("a.txt", "ok\n"), (copy) => copy.writeUInt8(0x62, 0));
		expect(read(summed).problem).toBe(refused("the tar archive", "a damaged size at byte 0"));
		expect(read(marked)).toEqual({ found: [], problem });
	});

	it("fails with a header in a compressed entry, as readers may go on from it", () => {
		for (const over of [gzipOver, zstdOver]) {
			const holder = over(Buffer.concat([Buffer.alloc(512), entry]));
			expect(read(Buffer.concat([tarEntry("a", holder), close])), over.name).toEqual({
				found: [],
				problem: refused("the tar archive", "a header in the data at byte 512"),
			});
		}
	});
});

describe("the caps", () => {
	it("count stored zip entries toward the limit, also in a gzip stream", () => {
		const caps: Caps = { ratio: 1, min: 10_000, max: 10_000, depth: 4, parts: 10 };
		const stored = (size: number): Buffer => zip([{ name: "a.bin", data: noise(size), method: 0 }]);
		expect(read(stored(6000), caps)).toEqual({ found: [] });
		expect(read(gzipSync(stored(3000)), caps)).toEqual({ found: [] });
		expect(read(gzipSync(stored(6000)), caps).problem).toMatch(/^decompresses to over 0 MiB /);
	});

	it("stop a bomb as too large before it is inflated, within a time bound", () => {
		const caps: Caps = { ratio: 1, min: 4096, max: 4096, depth: 4, parts: 10 };
		// 256 MiB of zeros, cut off: inflated in full, each would fail as cut off instead.
		const blocks = zeroBlocks(256);
		const frame = zstdCompressSync(Buffer.alloc(2 ** 20));
		const bombs: [string, Buffer][] = [
			["gzip", Buffer.concat([Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff]), blocks])],
			["zstd", Buffer.concat(Array.from({ length: 256 }, () => frame)).subarray(0, -2)],
			["zip", deflated(blocks)],
			["PDF", pdfPage("/Filter /FlateDecode", Buffer.concat([Buffer.from([0x78, 0x01]), blocks]))],
		];
		for (const [name, bomb] of bombs) {
			const started = process.cpuUsage();
			const { problem } = read(bomb, caps);
			const used = process.cpuUsage(started);
			expect(problem, name).toMatch(/^decompresses to over 0 MiB /);
			expect((used.user + used.system) / 1000, name).toBeLessThan(100);
		}
	});
});
