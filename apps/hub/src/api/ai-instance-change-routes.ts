import { TrainingPosture } from "@draftyak/protocol/entities/tool";
import { canonicalize, parseStrict } from "@draftyak/protocol/jcs";
import { Ulid } from "@draftyak/protocol/scalars";
import type {
	AiInstanceAdmin,
	NewProvider,
	ProviderChange,
	ProviderSaved,
	ProviderServer,
} from "../ai/instances/admin.ts";
import type { AiInstanceFormat } from "../ai/instances/configuration.ts";
import { deviceApiError } from "../authz/errors.ts";
import type { NativeDevicePeer } from "../authz/native-peer.ts";
import { fields, integer } from "../jobs/values.ts";
import {
	AI_INSTANCE_MAX_BYTES,
	AI_INSTANCE_PATH,
	AI_INSTANCE_REMOVAL_MAX_BYTES,
	AI_INSTANCE_REMOVE_PATH,
	changedInstanceId,
	isAiInstanceWrite,
	removedInstanceId,
} from "./ai-instance-change-paths.ts";
import { AI_INSTANCES_PATH } from "./ai-instance-paths.ts";
import { aiInstanceView } from "./ai-instances.ts";
import type { NativeApiErrorCode, NativeApiResponse } from "./router.ts";

export interface NativeAiInstanceChangeApiRoutes {
	dispatch(
		peer: NativeDevicePeer,
		method: string,
		path: string,
		body: Uint8Array | undefined,
	): NativeApiResponse | undefined;
	/** A removal, whose answer comes only when it has ended. Undefined for any other request. */
	dispatchLater(
		peer: NativeDevicePeer,
		method: string,
		path: string,
		body: Uint8Array | undefined,
	): Promise<NativeApiResponse> | undefined;
}
export interface NativeAiInstanceChangeApiRouteDescriptor {
	readonly operationId: "createAiInstance" | "changeAiInstance" | "removeAiInstance";
	readonly method: "POST" | "PUT";
	readonly path:
		| typeof AI_INSTANCES_PATH
		| typeof AI_INSTANCE_PATH
		| typeof AI_INSTANCE_REMOVE_PATH;
	readonly request: Readonly<{
		schemaRef: "draftyak.native.NewAiInstance" | "draftyak.native.AiInstanceChange" | null;
		maxBytes: number;
	}>;
	readonly response: Readonly<{
		schemaRef: "draftyak.native.AiInstanceSaved" | "draftyak.native.AiInstanceRemoval";
		maxBytes: number;
	}>;
	readonly errors: ReadonlyArray<Readonly<{ status: 400 | 403 | 503; code: NativeApiErrorCode }>>;
	readonly security: Readonly<{ nativeOnly: true; capability: "admin" }>;
}

const invalid = Object.freeze({ status: 400, code: "INVALID_REQUEST" } as const);
const forbidden = Object.freeze({ status: 403, code: "FORBIDDEN" } as const);
const unavailable = Object.freeze({ status: 503, code: "UNAVAILABLE" } as const);

function descriptor(
	operationId: NativeAiInstanceChangeApiRouteDescriptor["operationId"],
	method: NativeAiInstanceChangeApiRouteDescriptor["method"],
	path: NativeAiInstanceChangeApiRouteDescriptor["path"],
	request: NativeAiInstanceChangeApiRouteDescriptor["request"]["schemaRef"],
): NativeAiInstanceChangeApiRouteDescriptor {
	return Object.freeze({
		operationId,
		method,
		path,
		request: Object.freeze({
			schemaRef: request,
			maxBytes: request === null ? 0 : AI_INSTANCE_MAX_BYTES,
		}),
		response: Object.freeze(
			request === null
				? {
						schemaRef: "draftyak.native.AiInstanceRemoval",
						maxBytes: AI_INSTANCE_REMOVAL_MAX_BYTES,
					}
				: { schemaRef: "draftyak.native.AiInstanceSaved", maxBytes: AI_INSTANCE_MAX_BYTES },
		),
		errors: Object.freeze([invalid, forbidden, unavailable]),
		security: Object.freeze({ nativeOnly: true, capability: "admin" }),
	});
}
/** No route here takes or shows a key. A key has an operation of its own, approved with the PIN. */
export const NATIVE_AI_INSTANCE_CHANGE_API_ROUTE_DESCRIPTORS: readonly NativeAiInstanceChangeApiRouteDescriptor[] =
	Object.freeze([
		descriptor("createAiInstance", "POST", AI_INSTANCES_PATH, "draftyak.native.NewAiInstance"),
		descriptor("changeAiInstance", "PUT", AI_INSTANCE_PATH, "draftyak.native.AiInstanceChange"),
		descriptor("removeAiInstance", "POST", AI_INSTANCE_REMOVE_PATH, null),
	]);

const MAX_NOTICES = 32;
const MAX_NOTICE_LENGTH = 256;
const encoder = new TextEncoder();
function errorResponse({
	status,
	code,
}: NativeAiInstanceChangeApiRouteDescriptor["errors"][number]): NativeApiResponse {
	return Object.freeze({ status, body: encoder.encode(`{"code":"${code}"}`) });
}
function response(value: unknown, maxBytes: number): NativeApiResponse {
	const body = encoder.encode(canonicalize(value));
	return body.byteLength > maxBytes
		? errorResponse(unavailable)
		: Object.freeze({ status: 200, body });
}
const savedResponse = (saved: ProviderSaved): NativeApiResponse =>
	response(
		saved.outcome === "saved" ? { ...saved, instance: aiInstanceView(saved.instance) } : saved,
		AI_INSTANCE_MAX_BYTES,
	);
const failureResponse = (error: unknown): NativeApiResponse =>
	errorResponse(deviceApiError(error) === "FORBIDDEN" ? forbidden : unavailable);

// These read the shape alone. What a value may be is for the store to say, as `invalid`.
function text(value: unknown): string {
	if (typeof value !== "string") throw new TypeError("Text required");
	return value;
}
const model = (value: unknown): string | null => (value === null ? null : text(value));
function server(value: unknown): ProviderServer {
	const { endpoint, format, allowPlaintextLan } = fields(value, [
		"endpoint",
		"format",
		"allowPlaintextLan",
	]);
	if (typeof allowPlaintextLan !== "boolean") throw new TypeError("Answer required");
	return { endpoint: text(endpoint), format: text(format) as AiInstanceFormat, allowPlaintextLan };
}
function newProvider(value: unknown): NewProvider {
	const given = fields(value, ["name", "pluginId", "profile", "model", "training", "server"]);
	return {
		name: text(given.name),
		pluginId: text(given.pluginId),
		profile: text(given.profile),
		model: model(given.model),
		training: TrainingPosture.parse(given.training),
		server: given.server === null ? null : server(given.server),
	};
}
function providerChange(value: unknown): ProviderChange {
	const given = fields(value, ["configurationRevision"], ["model", "training", "server"]);
	return {
		configurationRevision: integer(given.configurationRevision, 1),
		...(given.model !== undefined && { model: model(given.model) }),
		...(given.training !== undefined && { training: TrainingPosture.parse(given.training) }),
		...(given.server !== undefined && { server: server(given.server) }),
	};
}
function parsed<T>(body: Uint8Array | undefined, read: (value: unknown) => T): T | undefined {
	if (body === undefined || body.byteLength > AI_INSTANCE_MAX_BYTES) return undefined;
	try {
		return read(parseStrict(body));
	} catch {
		return undefined;
	}
}

/** Adding, changing and removing the owner's model providers, on the caller's own session. */
export function createNativeAiInstanceChangeApiRoutes(
	admin?: AiInstanceAdmin,
): NativeAiInstanceChangeApiRoutes {
	return Object.freeze({
		dispatch(
			peer: NativeDevicePeer,
			method: string,
			path: string,
			body: Uint8Array | undefined,
		): NativeApiResponse | undefined {
			if (!isAiInstanceWrite(method, path)) return undefined;
			const id = changedInstanceId(method, path);
			if (id !== undefined && !Ulid.safeParse(id).success) return errorResponse(invalid);
			const change = id === undefined ? parsed(body, newProvider) : parsed(body, providerChange);
			if (change === undefined) return errorResponse(invalid);
			if (admin === undefined) return errorResponse(unavailable);
			try {
				return savedResponse(
					id === undefined
						? admin.create(peer, change as NewProvider)
						: admin.change(peer, id, change as ProviderChange),
				);
			} catch (error) {
				return failureResponse(error);
			}
		},
		dispatchLater(
			peer: NativeDevicePeer,
			method: string,
			path: string,
			body: Uint8Array | undefined,
		): Promise<NativeApiResponse> | undefined {
			const id = removedInstanceId(method, path);
			if (id === undefined) return undefined;
			if (body !== undefined || !Ulid.safeParse(id).success)
				return Promise.resolve(errorResponse(invalid));
			if (admin === undefined) return Promise.resolve(errorResponse(unavailable));
			return admin.remove(peer, id).then((answer) => {
				if (answer.outcome !== "removed") return response(answer, AI_INSTANCE_REMOVAL_MAX_BYTES);
				// It is gone by now, so a kind that says too much only gets its notice cut.
				const notices = answer.notices
					.slice(0, MAX_NOTICES)
					.map((notice) => notice.slice(0, MAX_NOTICE_LENGTH).toWellFormed());
				return response({ ...answer, notices }, AI_INSTANCE_REMOVAL_MAX_BYTES);
			}, failureResponse);
		},
	});
}
