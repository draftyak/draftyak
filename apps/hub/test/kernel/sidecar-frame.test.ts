import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	decodeLowerHex,
	type InitialFrame,
	type SidecarFrame,
	scanSidecarFrame,
} from "../../src/kernel/sidecar-frame.ts";

interface Synthetic {
	readonly key: Buffer;
	readonly bootstrap: Buffer;
	readonly mk: string;
	readonly bs: string;
}
type Payload = string | Uint8Array;
type Case = readonly [label: string, build: (values: Synthetic) => Payload];

const BACKSLASH = String.fromCharCode(0x5c);
const escaped = (code: number): string => `${BACKSLASH}u${code.toString(16).padStart(4, "0")}`;

function synthetic(): Synthetic {
	const key = randomBytes(32);
	const bootstrap = randomBytes(16);
	return { key, bootstrap, mk: key.toString("hex"), bs: bootstrap.toString("hex") };
}

const bytes = (payload: Payload): Buffer =>
	typeof payload === "string" ? Buffer.from(payload, "latin1") : Buffer.from(payload);

function scan(payload: Payload): SidecarFrame | undefined {
	const data = bytes(payload);
	return scanSidecarFrame(data, data.length);
}

const sender = ({ mk, bs }: Synthetic): string => `{"bootstrapSecret":"${bs}","masterKey":"${mk}"}`;
const keyFirst = ({ mk, bs }: Synthetic): string =>
	`{"masterKey":"${mk}","bootstrapSecret":"${bs}"}`;
const join = (...parts: Payload[]): Buffer => Buffer.concat(parts.map(bytes));

function expectInitial(payload: Payload, values: Synthetic): void {
	const data = bytes(payload);
	const frame = scanSidecarFrame(data, data.length);
	expect(frame?.kind).toBe("initial");
	expect(Object.isFrozen(frame)).toBe(true);
	const initial = frame as InitialFrame;
	const key = Buffer.alloc(32);
	const bootstrap = Buffer.alloc(16);
	try {
		decodeLowerHex(data, initial.masterKeyAt, key);
		decodeLowerHex(data, initial.bootstrapSecretAt, bootstrap);
		expect(key.equals(values.key)).toBe(true);
		expect(bootstrap.equals(values.bootstrap)).toBe(true);
	} finally {
		key.fill(0);
		bootstrap.fill(0);
		data.fill(0);
	}
}

describe("sidecar frame grammar", () => {
	it("accepts the kept sender's compact initial frame in both key orders", () => {
		const values = synthetic();
		expectInitial(sender(values), values);
		expectInitial(keyFirst(values), values);
	});

	it("accepts ordinary JSON whitespace around every token", () => {
		const values = synthetic();
		const spaced = ` \t\r\n{ \n"masterKey"\t: \r"${values.mk}" ,\n\t"bootstrapSecret" :"${values.bs}"\r\n} \t\n`;
		expectInitial(spaced, values);
		expectInitial(
			`{"bootstrapSecret"   :   "${values.bs}"   ,   "masterKey":"${values.mk}"}`,
			values,
		);
		for (const payload of [
			'{"power":"resumed"}',
			' { "power" : "resumed" } ',
			'\n{\t"power":\r"resumed"\n}\n',
		])
			expect(scan(payload)).toEqual({ kind: "resumed" });
		for (const payload of ['{"shutdown":true}', '\r\n{ "shutdown" :\ttrue }\r\n'])
			expect(scan(payload)).toEqual({ kind: "shutdown" });
		expect(Object.isFrozen(scan('{"power":"resumed"}'))).toBe(true);
		expect(Object.isFrozen(scan('{"shutdown":true}'))).toBe(true);
	});

	it("accepts whitespace padding up to the 1 MiB frame limit", () => {
		const values = synthetic();
		const initial = sender(values);
		expectInitial(initial + " ".repeat(1_048_576 - initial.length), values);
		const resumed = '{"power":"resumed"}';
		const padded = Buffer.alloc(1_048_576, 0x20);
		padded.write(resumed, 524_288, "latin1");
		expect(scanSidecarFrame(padded, padded.length)).toEqual({ kind: "resumed" });
		expect(scanSidecarFrame(Buffer.alloc(1_048_576, 0x20), 1_048_576)).toBeUndefined();
	});

	it("scans only the first length bytes of a larger arena", () => {
		const arena = join('{"shutdown":true}', '{"power":"resumed"}');
		expect(scanSidecarFrame(arena, 17)).toEqual({ kind: "shutdown" });
		expect(scanSidecarFrame(arena, 16)).toBeUndefined();
		expect(scanSidecarFrame(arena, arena.length)).toBeUndefined();
		for (const length of [0, -1, 0.5, Number.NaN, arena.length + 1])
			expect(scanSidecarFrame(arena, length)).toBeUndefined();
	});

	const refused: readonly (readonly [family: string, cases: readonly Case[]])[] = [
		[
			"escape",
			[
				["an escaped value character", () => `{"power":"resum${escaped(0x65)}d"}`],
				["an escaped field character", () => `{"pow${escaped(0x65)}r":"resumed"}`],
				["an escaped shutdown name", () => `{"${escaped(0x73)}hutdown":true}`],
				["an escaped quote in a value", () => `{"power":"${BACKSLASH}"resumed${BACKSLASH}""}`],
				["a solidus escape", () => `{"power":"resumed${BACKSLASH}/"}`],
				[
					"an escaped key digit",
					(v) => `{"masterKey":"${escaped(0x30)}${v.mk.slice(1)}","bootstrapSecret":"${v.bs}"}`,
				],
				[
					"an escaped key name",
					(v) => `{"master${escaped(0x4b)}ey":"${v.mk}","bootstrapSecret":"${v.bs}"}`,
				],
				[
					"an escaped bootstrap digit",
					(v) => `{"masterKey":"${v.mk}","bootstrapSecret":"${v.bs.slice(0, 31)}${escaped(0x61)}"}`,
				],
			],
		],
		[
			"non-ASCII",
			[
				[
					"a UTF-8 byte order mark",
					() => join(Uint8Array.of(0xef, 0xbb, 0xbf), '{"power":"resumed"}'),
				],
				[
					"a UTF-8 no-break space",
					() => join("{", Uint8Array.of(0xc2, 0xa0), '"power":"resumed"}'),
				],
				["a Latin-1 no-break space", () => join('{"shutdown":', Uint8Array.of(0xa0), "true}")],
				["a non-ASCII field name", () => join('{"p', Uint8Array.of(0xc3, 0xb6), 'wer":"resumed"}')],
				["a non-ASCII value", () => join('{"power":"res', Uint8Array.of(0xc3, 0xbc), 'med"}')],
				["a trailing continuation byte", () => join('{"power":"resumed"}', Uint8Array.of(0x80))],
				["an invalid UTF-8 byte", () => join(Uint8Array.of(0xff), '{"shutdown":true}')],
				[
					"a fullwidth key digit",
					(v) =>
						join(
							'{"masterKey":"',
							Uint8Array.of(0xef, 0xbc, 0x90),
							v.mk.slice(3),
							`","bootstrapSecret":"${v.bs}"}`,
						),
				],
			],
		],
		[
			"duplicate",
			[
				["a repeated power field", () => '{"power":"resumed","power":"resumed"}'],
				["a repeated shutdown field", () => '{"shutdown":true,"shutdown":true}'],
				[
					"a repeated master key with one value",
					(v) => `{"masterKey":"${v.mk}","masterKey":"${v.mk}","bootstrapSecret":"${v.bs}"}`,
				],
				[
					"a repeated master key with two values",
					(v) =>
						`{"masterKey":"${v.mk}","bootstrapSecret":"${v.bs}","masterKey":"${synthetic().mk}"}`,
				],
				[
					"a repeated bootstrap secret with one value",
					(v) => `{"bootstrapSecret":"${v.bs}","masterKey":"${v.mk}","bootstrapSecret":"${v.bs}"}`,
				],
				[
					"a repeated bootstrap secret with two values",
					(v) =>
						`{"bootstrapSecret":"${v.bs}","bootstrapSecret":"${synthetic().bs}","masterKey":"${v.mk}"}`,
				],
			],
		],
		[
			"extra",
			[
				["power with shutdown", () => '{"power":"resumed","shutdown":true}'],
				["shutdown with power", () => '{"shutdown":true,"power":"resumed"}'],
				[
					"an initial frame with power",
					(v) => `{"masterKey":"${v.mk}","bootstrapSecret":"${v.bs}","power":"resumed"}`,
				],
				[
					"an initial frame with shutdown",
					(v) => `{"shutdown":true,"masterKey":"${v.mk}","bootstrapSecret":"${v.bs}"}`,
				],
				["trailing data", () => '{"power":"resumed"}x'],
				["a second object", () => '{"power":"resumed"}{"power":"resumed"}'],
				["a trailing comma", () => '{"power":"resumed",}'],
				["a trailing NUL", () => join('{"power":"resumed"}', Uint8Array.of(0))],
				["a second value", () => '{"power":"resumed" "resumed"}'],
				["a trailing initial comma", (v) => `{"masterKey":"${v.mk}","bootstrapSecret":"${v.bs}",}`],
			],
		],
		[
			"missing",
			[
				["an initial frame without a bootstrap secret", (v) => `{"masterKey":"${v.mk}"}`],
				["an initial frame without a master key", (v) => `{"bootstrapSecret":"${v.bs}"}`],
				["an empty object", () => "{}"],
				["an object with only whitespace", () => "{ \n }"],
				["only whitespace", () => " \t\r\n"],
				["a missing value", () => '{"power":}'],
				["a missing field", () => '{:"resumed"}'],
			],
		],
		[
			"unknown",
			[
				["a capitalized field", () => '{"Power":"resumed"}'],
				["an upper-case shutdown field", () => '{"SHUTDOWN":true}'],
				[
					"a lower-case master key field",
					(v) => `{"masterkey":"${v.mk}","bootstrapSecret":"${v.bs}"}`,
				],
				[
					"a lower-case bootstrap field",
					(v) => `{"masterKey":"${v.mk}","bootstrapsecret":"${v.bs}"}`,
				],
				["a ping field", () => '{"ping":true}'],
				["an unlock field", () => '{"unlock":true}'],
				["a resumed field", () => '{"resumed":true}'],
				["a control with an unknown field", () => '{"power":"resumed","extra":"x"}'],
				[
					"an initial frame with an unknown field",
					(v) => `{"masterKey":"${v.mk}","bootstrapSecret":"${v.bs}","extra":"x"}`,
				],
				["a field with a space", () => '{"power ":"resumed"}'],
				["a field prefix", () => '{"powerx":"resumed"}'],
				["an empty field", () => '{"":"resumed"}'],
			],
		],
		[
			"malformed",
			[
				["a missing colon", () => '{"power" "resumed"}'],
				["a doubled colon", () => '{"power"::"resumed"}'],
				["single quotes", () => "{'power':'resumed'}"],
				["an unquoted field", () => '{power:"resumed"}'],
				["an unquoted value", () => '{"power":resumed}'],
				["an unterminated field", () => '{"power'],
				["an unterminated value", () => '{"power":"resumed'],
				["a missing closing brace", () => '{"power":"resumed"'],
				["a leading comma", () => '{,"power":"resumed"}'],
				["a comment", () => '{/* x */"power":"resumed"}'],
				["a top-level array", () => '[{"power":"resumed"}]'],
				["a top-level string", () => '"resumed"'],
				["a top-level number", () => "1"],
				["a top-level literal", () => "true"],
				["a top-level null", () => "null"],
				["a nested object", () => '{"power":{"resumed":true}}'],
				["an array value", () => '{"power":["resumed"]}'],
				["a null control", () => '{"power":null}'],
				["a false shutdown", () => '{"shutdown":false}'],
				["a numeric shutdown", () => '{"shutdown":1}'],
				["a quoted shutdown", () => '{"shutdown":"true"}'],
				["a capitalized literal", () => '{"shutdown":True}'],
				["a truncated literal", () => '{"shutdown":tru}'],
				["a longer literal", () => '{"shutdown":truex}'],
				["a capitalized control value", () => '{"power":"Resumed"}'],
				["a padded control value", () => '{"power":"resumed "}'],
				["a short control value", () => '{"power":"resume"}'],
				["a control character in a value", () => '{"power":"resumed\t"}'],
				["vertical tab whitespace", () => '{\v"power":"resumed"}'],
				["form feed whitespace", () => '{"power":"resumed"}\f'],
				[
					"an upper-case master key",
					(v) => `{"masterKey":"${v.mk.toUpperCase()}","bootstrapSecret":"${v.bs}"}`,
				],
				[
					"an upper-case bootstrap secret",
					(v) => `{"masterKey":"${v.mk}","bootstrapSecret":"${v.bs.toUpperCase()}"}`,
				],
				[
					"one upper-case key digit",
					(v) => `{"masterKey":"A${v.mk.slice(1)}","bootstrapSecret":"${v.bs}"}`,
				],
				[
					"a non-hex key digit",
					(v) => `{"masterKey":"${v.mk.slice(0, 63)}g","bootstrapSecret":"${v.bs}"}`,
				],
				[
					"a 63-digit master key",
					(v) => `{"masterKey":"${v.mk.slice(1)}","bootstrapSecret":"${v.bs}"}`,
				],
				["a 65-digit master key", (v) => `{"masterKey":"${v.mk}0","bootstrapSecret":"${v.bs}"}`],
				[
					"a 31-digit bootstrap secret",
					(v) => `{"masterKey":"${v.mk}","bootstrapSecret":"${v.bs.slice(1)}"}`,
				],
				[
					"a 33-digit bootstrap secret",
					(v) => `{"masterKey":"${v.mk}","bootstrapSecret":"${v.bs}0"}`,
				],
				["swapped secret lengths", (v) => `{"masterKey":"${v.bs}","bootstrapSecret":"${v.mk}"}`],
				["an empty master key", (v) => `{"masterKey":"","bootstrapSecret":"${v.bs}"}`],
				[
					"a prefixed bootstrap secret",
					(v) => `{"masterKey":"${v.mk}","bootstrapSecret":"0x${v.bs.slice(2)}"}`,
				],
				[
					"a space inside a key",
					(v) =>
						`{"masterKey":"${v.mk.slice(0, 32)} ${v.mk.slice(33)}","bootstrapSecret":"${v.bs}"}`,
				],
				["an unquoted master key", (v) => `{"masterKey":${v.mk},"bootstrapSecret":"${v.bs}"}`],
				["a numeric master key", (v) => `{"masterKey":1,"bootstrapSecret":"${v.bs}"}`],
				["an array master key", (v) => `{"masterKey":["${v.mk}"],"bootstrapSecret":"${v.bs}"}`],
				["an unterminated master key", (v) => `{"masterKey":"${v.mk},"bootstrapSecret":"${v.bs}"}`],
			],
		],
		[
			"token substitution",
			[
				["x for the opening brace", () => 'x"power":"resumed"}'],
				["a semicolon for the colon", () => '{"power";"resumed"}'],
				[
					"a semicolon for the comma between members",
					(v) => `{"masterKey":"${v.mk}";"bootstrapSecret":"${v.bs}"}`,
				],
				[
					"a single quote opening the master key",
					(v) => `{"masterKey":'${v.mk}","bootstrapSecret":"${v.bs}"}`,
				],
				[
					"a single quote closing the master key",
					(v) => `{"masterKey":"${v.mk}',"bootstrapSecret":"${v.bs}"}`,
				],
				[
					"x for the quote closing the last member",
					(v) => `{"masterKey":"${v.mk}","bootstrapSecret":"${v.bs}x}`,
				],
			],
		],
	];

	for (const [family, cases] of refused) {
		it.each(cases)(`refuses ${family}: %s`, (_label, build) => {
			const values = synthetic();
			expect(scan(build(values))).toBeUndefined();
		});
	}

	it("refuses empty and over-long lengths before reading", () => {
		expect(scanSidecarFrame(new Uint8Array(0), 0)).toBeUndefined();
		const payload = bytes('{"shutdown":true}');
		expect(scanSidecarFrame(payload, payload.length + 1)).toBeUndefined();
	});

	it("decodes every byte value from lower-case hex", () => {
		const all = Uint8Array.from({ length: 256 }, (_, i) => i);
		const hex = bytes(Buffer.from(all).toString("hex"));
		const decoded = Buffer.alloc(256);
		decodeLowerHex(hex, 0, decoded);
		expect(decoded.equals(all)).toBe(true);
		const offset = join("xyz", hex);
		const window = Buffer.alloc(16);
		decodeLowerHex(offset, 3 + 2 * 240, window);
		expect(window.equals(all.subarray(240))).toBe(true);
	});
});

type StartField = "masterKey" | "bootstrapSecret" | "recoveryCode" | "pin" | "backupFile";
/** Every field of the longest form as its own JSON text, so a test can spoil just one. */
type StartFields = Record<StartField, string>;

const START_FIELDS: readonly StartField[] = [
	"masterKey",
	"bootstrapSecret",
	"recoveryCode",
	"pin",
	"backupFile",
];
const hex = (value: string | Uint8Array): string => `"${Buffer.from(value).toString("hex")}"`;

function startFields(changes: Partial<StartFields> = {}): StartFields {
	return {
		masterKey: hex(randomBytes(32)),
		bootstrapSecret: hex(randomBytes(16)),
		recoveryCode: hex(randomBytes(20)),
		pin: '"27182818"',
		backupFile: hex("/home/DYTEST/Sicherung äöü.dyk"),
		...changes,
	};
}
const members = (fields: Readonly<Partial<Record<string, string>>>): string[] =>
	Object.entries(fields).map(([name, value]) => `"${name}":${value}`);
const object = (fields: Readonly<Partial<Record<string, string>>>): string =>
	`{${members(fields).join(",")}}`;

describe("the initial frame that starts from a backup file", () => {
	/** The digits each offset and length point at, quoted again. */
	function read(payload: string): Partial<StartFields> {
		const frame = scan(payload);
		if (frame?.kind !== "initial" || !frame.restore) return expect.unreachable("no such frame");
		expect(Object.isFrozen(frame) && Object.isFrozen(frame.restore)).toBe(true);
		const { recoveryCodeAt, pinAt, pinLength, backupFileAt, backupFileLength } = frame.restore;
		const text = (at: number, digits: number): string => `"${payload.slice(at, at + digits)}"`;
		return {
			masterKey: text(frame.masterKeyAt, 64),
			bootstrapSecret: text(frame.bootstrapSecretAt, 32),
			recoveryCode: text(recoveryCodeAt, 40),
			pin: text(pinAt, pinLength),
			backupFile: text(backupFileAt, 2 * backupFileLength),
		};
	}

	it("finds every field in any order, with ordinary whitespace", () => {
		const fields = startFields();
		for (const order of [START_FIELDS, START_FIELDS.toReversed()]) {
			const sorted = Object.fromEntries(order.map((name) => [name, fields[name]]));
			expect(read(object(sorted))).toEqual(fields);
			expect(
				read(` {\n${members(sorted).join(" ,\r\n\t").replaceAll('":"', '" : "')} }\n`),
			).toEqual(fields);
		}
	});

	it.each<[string, Partial<StartFields>]>([
		["the shortest PIN and path", { pin: '"012345"', backupFile: '"2f"' }],
		["the longest PIN", { pin: `"${"9".repeat(64)}"` }],
		["the longest path", { backupFile: `"${"0f".repeat(4_096)}"` }],
	])("takes %s", (_, changes) => {
		const fields = startFields(changes);
		expect(read(object(fields))).toEqual(fields);
	});

	it("takes exactly the fields of one of the three forms", () => {
		const fields = startFields();
		const accepted: string[] = [];
		for (let chosen = 0; chosen < 2 ** START_FIELDS.length; chosen++) {
			const names = START_FIELDS.filter((_, index) => (chosen & (1 << index)) !== 0);
			const some = Object.fromEntries(names.map((name) => [name, fields[name]]));
			if (scan(object(some))) accepted.push(names.join());
		}
		expect(accepted).toEqual([
			"masterKey,bootstrapSecret",
			"masterKey,bootstrapSecret,recoveryCode",
			START_FIELDS.join(),
		]);
		const { masterKey, bootstrapSecret, recoveryCode } = fields;
		const normal = { masterKey, bootstrapSecret };
		for (const [form, more] of [
			[normal, []],
			[{ ...normal, recoveryCode }, ["recoveryCodeAt"]],
			[fields, ["restore"]],
		] as const)
			expect(Object.keys(scan(object(form)) ?? {})).toEqual([
				"kind",
				"masterKeyAt",
				"bootstrapSecretAt",
				...more,
			]);
	});

	it("refuses any field twice and any other field beside them", () => {
		const fields = startFields();
		const [first, ...rest] = members(fields);
		for (const extra of [
			...members(startFields()),
			'"power":"resumed"',
			'"shutdown":true',
			'"restore":true',
			'"recoverycode":"x"',
			'"PIN":"27182818"',
		])
			expect(scan(`{${[first, extra, ...rest].join(",")}}`), extra.slice(0, 14)).toBeUndefined();
	});

	const wrongText: readonly (readonly [string, string])[] = [
		["a number", "1"],
		["null", "null"],
		["true", "true"],
		["an object", "{}"],
		["empty text", '""'],
	];
	const digits = (count: number, digit = "a"): string => `"${digit.repeat(count)}"`;
	it.each<[StartField, string, string]>([
		...START_FIELDS.flatMap((name) =>
			wrongText.map(([label, value]): [StartField, string, string] => [name, label, value]),
		),
		["masterKey", "63 digits", digits(63)],
		["masterKey", "65 digits", digits(65)],
		["bootstrapSecret", "31 digits", digits(31)],
		["bootstrapSecret", "33 digits", digits(33)],
		["recoveryCode", "39 digits", digits(39)],
		["recoveryCode", "41 digits", digits(41)],
		["recoveryCode", "upper-case digits", digits(40, "A")],
		["recoveryCode", "another digit", digits(40, "g")],
		["recoveryCode", "the printed code", '"ABCD-EFGH-JKMN-PQRS-TVWX-YZ01-2345-6789"'],
		["recoveryCode", "a list", `[${digits(40)}]`],
		["pin", "5 digits", digits(5, "1")],
		["pin", "65 digits", digits(65, "1")],
		["pin", "a letter", '"1234567a"'],
		["pin", "a space", '"123 456"'],
		["pin", "a sign", '"+123456"'],
		["pin", "8 digits without quotes", "27182818"],
		["pin", "a list", '["27182818"]'],
		["backupFile", "an odd count of digits", digits(3)],
		["backupFile", "one digit", digits(1)],
		["backupFile", "8,194 digits", digits(8_194)],
		["backupFile", "upper-case digits", digits(4, "A")],
		["backupFile", "the plain path", '"/home/DYTEST/backup.dyk"'],
		["backupFile", "a list", `[${hex("/a")}]`],
	])("refuses for %s: %s", (name, _, value) => {
		expect(scan(object(startFields()))).toBeDefined();
		expect(scan(object(startFields({ [name]: value })))).toBeUndefined();
	});

	it("refuses the frame cut at any byte, and any byte after it", () => {
		const payload = object(startFields());
		const data = bytes(payload);
		const accepted = [];
		for (let length = 0; length < data.length; length++)
			if (scanSidecarFrame(data, length)) accepted.push(length);
		expect(accepted).toEqual([]);
		for (const after of ["x", "}", ",", "\0", "{}", payload])
			expect(scan(payload + after), after.slice(0, 2)).toBeUndefined();
	});
});

describe("a recovery code in the initial frame", () => {
	const code = randomBytes(20);
	const rc = code.toString("hex");
	const withCode = (values: Synthetic, value: string): string =>
		`${keyFirst(values).slice(0, -1)},"recoveryCode":${value}}`;

	it("is an optional third member, in any order", () => {
		const values = synthetic();
		const key = `"masterKey":"${values.mk}"`;
		const secret = `"bootstrapSecret":"${values.bs}"`;
		const third = `"recoveryCode":"${rc}"`;
		for (const order of [
			[key, secret, third],
			[key, third, secret],
			[secret, key, third],
			[secret, third, key],
			[third, key, secret],
			[third, secret, key],
		])
			for (const payload of [`{${order.join(",")}}`, `\n{ ${order.join(" ,\t")}\r\n} `]) {
				expectInitial(payload, values);
				const { recoveryCodeAt } = scan(payload) as InitialFrame;
				const decoded = Buffer.alloc(20);
				decodeLowerHex(bytes(payload), recoveryCodeAt ?? expect.unreachable(), decoded);
				expect(decoded.equals(code)).toBe(true);
			}
		expect((scan(keyFirst(values)) as InitialFrame).recoveryCodeAt).toBeUndefined();
	});

	it.each<Case>([
		["39 digits", (v) => withCode(v, `"${rc.slice(1)}"`)],
		["41 digits", (v) => withCode(v, `"${rc}0"`)],
		["no digits", (v) => withCode(v, '""')],
		["a bootstrap secret's length", (v) => withCode(v, `"${v.bs}"`)],
		["upper-case digits", (v) => withCode(v, `"${rc.toUpperCase()}"`)],
		["one upper-case digit", (v) => withCode(v, `"A${rc.slice(1)}"`)],
		["a digit that isn't hex", (v) => withCode(v, `"${rc.slice(1)}g"`)],
		["an escaped digit", (v) => withCode(v, `"${escaped(0x30)}${rc.slice(1)}"`)],
		["the form that people read", (v) => withCode(v, `"${"ABCD-".repeat(8).slice(0, -1)}"`)],
		["no quotes", (v) => withCode(v, rc)],
		["null", (v) => withCode(v, "null")],
		["an array", (v) => withCode(v, `["${rc}"]`)],
		["the same code again", (v) => withCode(v, `"${rc}","recoveryCode":"${rc}"`)],
		["another code", (v) => withCode(v, `"${rc}","recoveryCode":"${v.bs}00000000"`)],
		["another letter case in its name", (v) => withCode(v, `"${rc}"`).replace("Code", "code")],
	])("is refused with %s", (_label, build) => {
		const values = synthetic();
		expect(scan(withCode(values, `"${rc}"`))?.kind).toBe("initial");
		expect(scan(build(values))).toBeUndefined();
	});

	it("comes only with a master key and a bootstrap secret", () => {
		const { mk, bs } = synthetic();
		for (const others of [
			"",
			`,"masterKey":"${mk}"`,
			`,"bootstrapSecret":"${bs}"`,
			',"power":"resumed"',
			',"shutdown":true',
			`,"masterKey":"${mk}","bootstrapSecret":"${bs}","shutdown":true`,
		])
			expect(scan(`{"recoveryCode":"${rc}"${others}}`), others).toBeUndefined();
	});
});
