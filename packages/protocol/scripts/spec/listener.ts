import * as z from "zod";
import {
	ListenerAck,
	ListenerDisposition,
	ListenerListenRequest,
	ListenerListenResult,
} from "../../src/listener-v1.ts";

export const path = "schemas/listener-v1.schema.json";
export const schema: z.ZodType = z.union([
	ListenerListenRequest.meta({ title: "ListenerListenRequest" }),
	ListenerListenResult.meta({ title: "ListenerListenResult" }),
	ListenerDisposition.meta({ title: "ListenerDisposition" }),
	ListenerAck.meta({ title: "ListenerAck" }),
]);
