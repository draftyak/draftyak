export { PluginActivationError, type PluginActivationErrorCode } from "./errors.ts";
export {
	type ActivePluginInstance,
	activePluginInstance,
	isPluginInstanceOn,
	type SwitchedOffInstance,
} from "./instances.ts";
export type { PluginReview } from "./review.ts";
export {
	openPluginActivations,
	type PluginActivations,
	type PluginActivationsOptions,
	type PluginApprovals,
} from "./service.ts";
