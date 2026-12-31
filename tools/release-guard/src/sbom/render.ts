import type { Component } from "./licenses.ts";

interface Release {
	readonly version: string;
	// Such as win-x64.
	readonly target: string;
}

// By code unit, so the order is the same on every system.
const byRef = (a: Component, b: Component): number => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0);

// CycloneDX takes an id only from SPDX's own list. Anything else is an expression.
const listedId = /^(?!LicenseRef-)[\w.-]+$/;

function bom(release: Release, components: readonly Component[]): string {
	const document = {
		$schema: "http://cyclonedx.org/schema/bom-1.6.schema.json",
		bomFormat: "CycloneDX",
		specVersion: "1.6",
		version: 1,
		metadata: {
			component: {
				type: "application",
				"bom-ref": `draftyak@${release.version}`,
				name: "draftyak",
				version: release.version,
			},
			properties: [{ name: "draftyak:target", value: release.target }],
		},
		components: components.map(({ ref, name, version, license, source }) => ({
			type: "library",
			"bom-ref": ref,
			name,
			version,
			licenses: [listedId.test(license) ? { license: { id: license } } : { expression: license }],
			purl: ref,
			externalReferences: [{ type: "distribution", url: source }],
		})),
	};
	return `${JSON.stringify(document, null, 2)}\n`;
}

function notices(release: Release, components: readonly Component[]): string {
	const numbers = new Map<string, number>();
	const number = (text: string): number => {
		const known = numbers.get(text) ?? numbers.size + 1;
		numbers.set(text, known);
		return known;
	};
	const entries = components.map(({ ref, license, source, texts }) =>
		[
			`Component: ${ref}`,
			`License: ${license}`,
			`Source: ${source}`,
			`Texts: ${texts.map(({ file, text }) => `${number(text)} (${file})`).join(", ")}`,
		].join("\n"),
	);
	// Indented, so that no line of a text can read as a component.
	const texts = [...numbers].map(
		([text, index]) => `---------- Text ${index} ----------\n\n${text.replace(/^(?=.)/gm, "  ")}`,
	);
	return `${[
		`Third-party software in DraftYak ${release.version} for ${release.target}`,
		"Each component is listed with its license, where that exact version can be downloaded, and\nthe numbers of its license texts, which follow the list. Shared texts are printed once.",
		...entries,
		...texts,
	].join("\n\n")}\n`;
}

/** Both files. The same components always give the same bytes. */
export function render(
	release: Release,
	components: readonly Component[],
): { readonly bom: string; readonly notices: string } {
	const sorted = components.toSorted(byRef);
	if (sorted.length === 0) throw new Error("no components");
	for (const [index, { ref }] of sorted.entries())
		if (ref === sorted[index + 1]?.ref) throw new Error(`${ref} is listed twice`);
	return { bom: bom(release, sorted), notices: notices(release, sorted) };
}
