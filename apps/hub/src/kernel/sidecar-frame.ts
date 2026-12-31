// The sidecar stdin payload grammar: one flat ASCII JSON object of an accepted shape, with
// ordinary JSON whitespace and its members in any order. Payload bytes are only compared and
// decoded as numbers.

/** The three further fields of an initial frame that starts the hub from a backup file. */
export interface RestoreFields {
	/** Offset of the 40 lower-hex recovery code digits. */
	readonly recoveryCodeAt: number;
	/** Offset of the new PIN, 6 to 64 decimal digits. */
	readonly pinAt: number;
	readonly pinLength: number;
	/** Offset of the backup file's path: its 1 to 4,096 UTF-8 bytes in lower hex. */
	readonly backupFileAt: number;
	readonly backupFileLength: number;
}
export interface InitialFrame {
	readonly kind: "initial";
	/** Offset of the 64 lower-hex master key digits. */
	readonly masterKeyAt: number;
	/** Offset of the 32 lower-hex bootstrap secret digits. */
	readonly bootstrapSecretAt: number;
	/** Offset of the 40 lower-hex recovery code digits of a first start: only without the rest. */
	readonly recoveryCodeAt?: number;
	/** Only when all three of its fields are there. */
	readonly restore?: RestoreFields;
}
export interface ControlFrame {
	readonly kind: "resumed" | "shutdown";
}
export type SidecarFrame = InitialFrame | ControlFrame;

const QUOTE = 0x22;
const COMMA = 0x2c;
const COLON = 0x3a;
const OPEN = 0x7b;
const CLOSE = 0x7d;

const MASTER_KEY = 1;
const BOOTSTRAP_SECRET = 2;
const POWER = 4;
const SHUTDOWN = 8;
const RECOVERY_CODE = 16;
const PIN = 32;
const BACKUP_FILE = 64;
const START = MASTER_KEY | BOOTSTRAP_SECRET;
const FIRST_START = START | RECOVERY_CODE;
const START_FROM_BACKUP = FIRST_START | PIN | BACKUP_FILE;
const FIELDS: readonly (readonly [name: string, field: number])[] = [
	['"masterKey"', MASTER_KEY],
	['"bootstrapSecret"', BOOTSTRAP_SECRET],
	['"power"', POWER],
	['"shutdown"', SHUTDOWN],
	['"recoveryCode"', RECOVERY_CODE],
	['"pin"', PIN],
	['"backupFile"', BACKUP_FILE],
];
const RESUMED_FRAME: ControlFrame = Object.freeze({ kind: "resumed" });
const SHUTDOWN_FRAME: ControlFrame = Object.freeze({ kind: "shutdown" });

const isSpace = (byte: number | undefined): boolean =>
	byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;

const isDigit = (byte: number | undefined): boolean =>
	byte !== undefined && byte >= 0x30 && byte <= 0x39;

const isLowerHex = (byte: number | undefined): boolean =>
	isDigit(byte) || (byte !== undefined && byte >= 0x61 && byte <= 0x66);

function skipSpace(bytes: Uint8Array, end: number, at: number): number {
	while (at < end && isSpace(bytes[at])) at++;
	return at;
}

// The offset after text when the bytes at the offset spell it exactly, or -1.
function match(bytes: Uint8Array, end: number, at: number, text: string): number {
	if (at + text.length > end) return -1;
	for (let i = 0; i < text.length; i++) if (bytes[at + i] !== text.charCodeAt(i)) return -1;
	return at + text.length;
}

// The offset after a quoted run of min to max accepted digits, or -1.
function quoted(
	bytes: Uint8Array,
	end: number,
	at: number,
	accepts: (byte: number | undefined) => boolean,
	min: number,
	max = min,
): number {
	if (at >= end || bytes[at] !== QUOTE) return -1;
	const first = at + 1;
	let next = first;
	while (next < end && next - first < max && accepts(bytes[next])) next++;
	return next - first >= min && next < end && bytes[next] === QUOTE ? next + 1 : -1;
}

/** Classify the first length payload bytes, or return undefined for anything else. */
export function scanSidecarFrame(bytes: Uint8Array, length: number): SidecarFrame | undefined {
	if (!Number.isSafeInteger(length) || length < 1 || length > bytes.length) return undefined;
	let at = skipSpace(bytes, length, 0);
	if (at >= length || bytes[at] !== OPEN) return undefined;
	let seen = 0;
	let masterKeyAt = -1;
	let bootstrapSecretAt = -1;
	let recoveryCodeAt = -1;
	let pinAt = -1;
	let pinLength = 0;
	let backupFileAt = -1;
	let backupFileLength = 0;
	for (;;) {
		at = skipSpace(bytes, length, at + 1);
		let field = 0;
		for (const [name, candidate] of FIELDS) {
			const next = match(bytes, length, at, name);
			if (next !== -1) {
				field = candidate;
				at = next;
				break;
			}
		}
		if (field === 0 || (seen & field) !== 0) return undefined;
		seen |= field;
		at = skipSpace(bytes, length, at);
		if (at >= length || bytes[at] !== COLON) return undefined;
		at = skipSpace(bytes, length, at + 1);
		if (field === MASTER_KEY) {
			masterKeyAt = at + 1;
			at = quoted(bytes, length, at, isLowerHex, 64);
		} else if (field === BOOTSTRAP_SECRET) {
			bootstrapSecretAt = at + 1;
			at = quoted(bytes, length, at, isLowerHex, 32);
		} else if (field === RECOVERY_CODE) {
			recoveryCodeAt = at + 1;
			at = quoted(bytes, length, at, isLowerHex, 40);
		} else if (field === PIN) {
			pinAt = at + 1;
			at = quoted(bytes, length, at, isDigit, 6, 64);
			pinLength = at - 1 - pinAt;
		} else if (field === BACKUP_FILE) {
			backupFileAt = at + 1;
			at = quoted(bytes, length, at, isLowerHex, 2, 8_192);
			backupFileLength = (at - 1 - backupFileAt) / 2;
			if (!Number.isInteger(backupFileLength)) return undefined;
		} else {
			at = match(bytes, length, at, field === POWER ? '"resumed"' : "true");
		}
		if (at === -1) return undefined;
		at = skipSpace(bytes, length, at);
		if (at >= length) return undefined;
		if (bytes[at] === CLOSE) break;
		if (bytes[at] !== COMMA) return undefined;
	}
	if (skipSpace(bytes, length, at + 1) !== length) return undefined;
	if (seen === START) return Object.freeze({ kind: "initial", masterKeyAt, bootstrapSecretAt });
	if (seen === FIRST_START)
		return Object.freeze({ kind: "initial", masterKeyAt, bootstrapSecretAt, recoveryCodeAt });
	if (seen === START_FROM_BACKUP) {
		const restore = Object.freeze({
			recoveryCodeAt,
			pinAt,
			pinLength,
			backupFileAt,
			backupFileLength,
		});
		return Object.freeze({ kind: "initial", masterKeyAt, bootstrapSecretAt, restore });
	}
	if (seen === POWER) return RESUMED_FRAME;
	if (seen === SHUTDOWN) return SHUTDOWN_FRAME;
	return undefined;
}

// '0'-'9' to 0-9 and 'a'-'f' to 10-15 without branching on the digit.
const nibble = (byte: number | undefined): number => {
	const value = byte ?? 0;
	return (value & 0x0f) + 9 * (value >> 6);
};

/** Decode scanned lower-hex digits at an offset into every byte of the target. */
export function decodeLowerHex(bytes: Uint8Array, at: number, into: Uint8Array): void {
	for (let i = 0; i < into.length; i++) {
		into[i] = (nibble(bytes[at + 2 * i]) << 4) | nibble(bytes[at + 2 * i + 1]);
	}
}
