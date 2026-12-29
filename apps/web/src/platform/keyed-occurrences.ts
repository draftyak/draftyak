export function keyedOccurrences<Value>(
	values: readonly Value[],
	identity: (value: Value) => string,
): readonly { readonly key: string; readonly value: Value }[] {
	const occurrences = new Map<string, number>();
	return values.map((value) => {
		const identityKey = identity(value);
		const occurrence = occurrences.get(identityKey) ?? 0;
		occurrences.set(identityKey, occurrence + 1);
		return { key: JSON.stringify([identityKey, occurrence]), value };
	});
}
