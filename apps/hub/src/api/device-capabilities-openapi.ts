import {
	DEVICE_CAPABILITIES_MAX_BYTES,
	DEVICE_CAPABILITIES_PATH,
	DEVICE_CAPABILITIES_REQUEST_BYTES,
} from "./device-capabilities-paths.ts";
import type { MailOpenApiDocument } from "./mail-openapi.ts";
import {
	type buildNativeApiOpenApi,
	copyJson,
	errorResponses,
	type NativeApiOpenApiSchemas,
	record,
	relocateSchema,
} from "./openapi.ts";

type Build = (...input: Parameters<typeof buildNativeApiOpenApi>) => MailOpenApiDocument;
export interface DeviceCapabilitiesSchemas {
	readonly deviceId: Readonly<Record<string, unknown>>;
	/** The request and the answer. */
	readonly bodies: NativeApiOpenApiSchemas;
}
export interface DeviceCapabilitiesOpenApiDocument extends Omit<MailOpenApiDocument, "paths"> {
	paths: Record<string, Record<string, object>>;
}

const KEPT = "draftyak.native.KeptCapabilities";
const NARROWED = "draftyak.native.NarrowedDevice";
const ROUTE = {
	operationId: "narrowDeviceCapabilities",
	method: "PUT",
	path: DEVICE_CAPABILITIES_PATH,
	request: { schemaRef: KEPT, maxBytes: DEVICE_CAPABILITIES_REQUEST_BYTES },
	response: { schemaRef: NARROWED, maxBytes: DEVICE_CAPABILITIES_MAX_BYTES },
	errors: [
		{ status: 400, code: "INVALID_REQUEST" },
		{ status: 403, code: "FORBIDDEN" },
		{ status: 404, code: "NOT_FOUND" },
		{ status: 503, code: "UNAVAILABLE" },
	],
	security: { nativeOnly: true, capability: "admin" },
} as const;

function refuse(): never {
	throw new Error("Invalid native API description");
}
const media = ({ schemaRef, maxBytes }: { schemaRef: string; maxBytes: number }) => ({
	"application/json": {
		schema: { $ref: `#/components/schemas/${schemaRef}` },
		"x-draftyak-max-bytes": maxBytes,
	},
});

/** Describes how rights are taken from a device; everything else is the given builder's. */
export function withDeviceCapabilities(
	build: Build,
	{ deviceId, bodies }: DeviceCapabilitiesSchemas,
): (...input: Parameters<Build>) => DeviceCapabilitiesOpenApiDocument {
	return (descriptors, ...schemas) => {
		const own = descriptors.filter(({ path }) => path === DEVICE_CAPABILITIES_PATH);
		if (JSON.stringify(copyJson(own)) !== JSON.stringify(copyJson([ROUTE]))) refuse();
		if (Object.keys(bodies).sort().join() !== [KEPT, NARROWED].join()) refuse();
		const document = build(
			descriptors.filter(({ path }) => path !== DEVICE_CAPABILITIES_PATH),
			...schemas,
		);
		const described = Object.fromEntries(
			[KEPT, NARROWED].map((id) => {
				const schema = record(copyJson(bodies[id]));
				const root = record(copyJson(schema));
				return [id, record(relocateSchema(schema, root, true, `#/components/schemas/${id}`))];
			}),
		);
		return {
			...document,
			paths: {
				...document.paths,
				[DEVICE_CAPABILITIES_PATH]: {
					put: {
						operationId: ROUTE.operationId,
						"x-draftyak-native-only": true,
						"x-draftyak-capability": ROUTE.security.capability,
						parameters: [
							{
								name: "deviceId",
								in: "path",
								required: true,
								schema: record(copyJson(deviceId)),
							},
						],
						requestBody: { required: true, content: media(ROUTE.request) },
						responses: {
							"200": {
								description: "What the device may still do",
								content: media(ROUTE.response),
							},
							...errorResponses(ROUTE.errors),
						},
					},
				},
			},
			components: { schemas: { ...document.components.schemas, ...described } },
		};
	};
}
