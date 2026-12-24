// A generated file's JSON text, laid out as Biome formats JSON in this repository (two-space
// indents, 100 columns), so lint and the generators' checks agree: an object's members one to a
// line, and an array on one line when that line fits, else its items one to a line, or as many
// numbers to a line as fit. Columns count UTF-16 units, as Biome counts ASCII text.
const WIDTH = 100;

export function jsonText(value: unknown): string {
	return `${layout(JSON.parse(JSON.stringify(value)), "", 0, 0)}\n`;
}

// The value on one line, or undefined when it holds an object with members, which always breaks.
function oneLine(value: unknown): string | undefined {
	if (Array.isArray(value)) {
		const items = value.map(oneLine);
		return items.includes(undefined) ? undefined : `[${items.join(", ")}]`;
	}
	if (value !== null && typeof value === "object") {
		return Object.keys(value).length === 0 ? "{}" : undefined;
	}
	// Biome drops an exponent's plus sign: 1e21, where JSON.stringify writes 1e+21.
	return typeof value === "number" ? String(value).replace("e+", "e") : JSON.stringify(value);
}

// The value at `indent`, after `before` columns of its line and before `after` (its comma).
function layout(value: unknown, indent: string, before: number, after: number): string {
	const flat = oneLine(value);
	const inner = `${indent}  `;
	if (Array.isArray(value) && value.length > 0) {
		if (flat !== undefined && before + flat.length + after <= WIDTH) return flat;
		const last = value.length - 1;
		if (value.every((item) => typeof item === "number")) {
			const lines: string[] = [];
			for (const [i, item] of value.entries()) {
				const text = `${oneLine(item)}${i < last ? "," : ""}`;
				const line = lines.at(-1);
				if (line !== undefined && line.length + 1 + text.length <= WIDTH) {
					lines[lines.length - 1] = `${line} ${text}`;
				} else lines.push(inner + text);
			}
			return `[\n${lines.join("\n")}\n${indent}]`;
		}
		const items = value.map(
			(item, i) => inner + layout(item, inner, inner.length, i < last ? 1 : 0),
		);
		return `[\n${items.join(",\n")}\n${indent}]`;
	}
	if (flat !== undefined) return flat;
	const entries = Object.entries(value as Record<string, unknown>);
	const members = entries.map(([key, item], i) => {
		const name = `${JSON.stringify(key)}: `;
		const end = i < entries.length - 1 ? 1 : 0;
		return inner + name + layout(item, inner, inner.length + name.length, end);
	});
	return `{\n${members.join(",\n")}\n${indent}}`;
}
