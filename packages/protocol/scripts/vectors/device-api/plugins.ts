import type { VectorFile } from "../../vectors.ts";
import { SNAPSHOT_IDS } from "../snapshot.ts";
import type { ApiCase } from "./cases.ts";
import { presets } from "./catalogue.ts";

type ObjectValue = Record<string, unknown>;
const route = "plugin-disable";
const LARGEST = Number.MAX_SAFE_INTEGER;
const request = {
	registryId: SNAPSHOT_IDS.op,
	versionId: SNAPSHOT_IDS.candidate,
	registryGeneration: 4,
};
const answer = { ...request, registryGeneration: 5 };
const swapped = { registryId: request.versionId, versionId: request.registryId };
export const pluginValues: Readonly<Record<string, unknown>> = {
	PluginDisableRequest: request,
	PluginDisabled: answer,
};
const without = (value: ObjectValue, member: string): ObjectValue =>
	Object.fromEntries(Object.entries(value).filter(([name]) => name !== member));

export function pluginCases(): ApiCase[] {
	const cases: ApiCase[] = [];
	const add = (name: string, action: string, fields: ObjectValue, valid = false): void => {
		cases.push({ id: `plugin-${name}`, action, ...fields, valid });
	};

	// The request and its answer have the same members and differ in the generations they take.
	for (const [action, form, value, smallest, largest] of [
		["request", "disable-request", request, 1, LARGEST - 1],
		["response", "disabled", answer, 2, LARGEST],
	] as const) {
		const sent = (label: string, changed: unknown, valid = false): void =>
			add(`${form}-${label}`, action, { route, value: changed }, valid);
		for (const member of Object.keys(value)) sent(`without-${member}`, without(value, member));
		sent("equal-ids", { ...value, versionId: value.registryId });
		sent("ids-of-another-plugin", { ...value, ...swapped }, true);
		for (const member of ["registryId", "versionId"] as const) {
			sent(`lower-case-${member}`, { ...value, [member]: value[member].toLowerCase() });
			sent(`short-${member}`, { ...value, [member]: value[member].slice(1) });
			sent(`null-${member}`, { ...value, [member]: null });
			sent(`list-as-${member}`, { ...value, [member]: [value[member]] });
		}
		sent("ids-as-list", {
			ids: [value.registryId, value.versionId],
			registryGeneration: value.registryGeneration,
		});
		sent("positional", Object.values(value));
		for (const [member, extra] of [
			["pin", "123456"],
			["pluginId", "channel-gmail"],
			["name", "DYTEST"],
			["version", "1.0.0"],
			["path", "C:/DYTEST"],
			["address", "owner@example.test"],
			["accounts", [SNAPSHOT_IDS.account]],
			["state", "disabled"],
			["intent", "disable"],
			["reason", "plugin_quarantined"],
		] as const)
			sent(`with-${member}`, { ...value, [member]: extra });

		const generation = (label: string, registryGeneration: unknown, valid = false): void =>
			sent(`generation-${label}`, { ...value, registryGeneration }, valid);
		generation("smallest", smallest, true);
		generation("below-the-smallest", smallest - 1);
		generation("largest", largest, true);
		generation("above-the-largest", largest + 1);
		generation("negative", -1);
		generation("fraction", 4.5);
		generation("text", "4");
		generation("null", null);
		generation("list", [4]);
		const text = JSON.stringify(value),
			member = `"registryGeneration":${value.registryGeneration}`;
		for (const [label, received, valid] of [
			["integral", `"registryGeneration":${value.registryGeneration}.0`, true],
			["exponent", `"registryGeneration":${value.registryGeneration}e0`, true],
			["fraction", `"registryGeneration":${value.registryGeneration}.5`, false],
			["unsafe", '"registryGeneration":9007199254740992', false],
			["repeated", `${member},${member}`, false],
			["another-registry-id", `${member},"registryId":"${SNAPSHOT_IDS.login}"`, false],
		] as const)
			add(
				`${form}-received-${label}`,
				action,
				{ route, receivedHex: Buffer.from(text.replace(member, received)).toString("hex") },
				valid,
			);
	}

	// Only the asked plugin and version, one generation later, is the answer.
	const check = (label: string, off: unknown, asked: unknown = request, valid = false): void =>
		add(`disabled-for-${label}`, "plugin-disabled", { answer: off, request: asked }, valid);
	check("its-request", answer, request, true);
	check(
		"the-smallest-generation",
		{ ...answer, registryGeneration: 2 },
		{ ...request, registryGeneration: 1 },
		true,
	);
	check(
		"the-largest-generation",
		{ ...answer, registryGeneration: LARGEST },
		{ ...request, registryGeneration: LARGEST - 1 },
		true,
	);
	check("another-plugin", { ...answer, registryId: SNAPSHOT_IDS.login });
	check("another-version", { ...answer, versionId: SNAPSHOT_IDS.login });
	check("ids-in-the-wrong-order", { ...answer, ...swapped });
	for (const [label, registryGeneration] of [
		["the-asked-generation", 4],
		["the-generation-before", 3],
		["a-later-generation", 6],
	] as const)
		check(label, { ...answer, registryGeneration });
	check("an-answer-with-state", { ...answer, state: "disabled" });
	check("an-answer-with-equal-ids", { ...answer, versionId: answer.registryId });
	check(
		"equal-ids",
		{ ...answer, versionId: answer.registryId },
		{
			...request,
			versionId: request.registryId,
		},
	);
	check("a-request-with-pin", answer, { ...request, pin: "123456" });
	check(
		"generation-zero",
		{ ...answer, registryGeneration: 1 },
		{ ...request, registryGeneration: 0 },
	);
	check("no-answer", null);
	check("no-request", answer, null);

	// It is no admin kind, so nobody can open an operation for it.
	const peer = {
		role: "device",
		known: true,
		revoked: false,
		epoch: 1,
		confirmedEpoch: 1,
		capabilities: presets.desktop,
		sidecarClaim: false,
		bootstrapDone: true,
	};
	add("disable-as-operation", "schema", {
		schema: "OperationRequest",
		value: { kind: "plugin.disable", ids: [request.registryId, request.versionId] },
	});
	for (const [label, at, kind] of [
		["operation", "new-operation", "plugin.disable"],
		["review", "operation-review", "plugin.disable"],
		["challenge", "challenge", "plugin.disable"],
	] as const)
		add(`disable-access-${label}`, "access", { route: at, peer, operation: { kind } });
	return cases;
}

export const generate = (): VectorFile[] => [
	{
		path: "device-api/plugins.json",
		content: {
			format: "draftyak.vectors.device-api.v1",
			description:
				"Switching a plugin off: the selection that the person saw, the answer at the next generation, and which answer belongs to which request.",
			cases: pluginCases(),
		},
	},
];
