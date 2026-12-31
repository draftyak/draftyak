import { createRecorder, type Recorder } from "@draftyak/fakes";

/** Marks a request that the hub makes by itself, such as its look at a mail it has just sent. */
export const HUB_REQUEST = "x-dytest-hub";

/** Records what the plugin asked for and leaves out the hub's own requests: the cases count them. */
export function pluginRecorder(): Recorder {
	const recorder = createRecorder({ headerValues: ["content-type"] });
	return {
		record: async (request) => {
			if (!request.headers.has(HUB_REQUEST)) await recorder.record(request);
		},
		takeRequests: () => recorder.takeRequests(),
	};
}
