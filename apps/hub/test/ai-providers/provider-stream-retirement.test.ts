import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import { it } from "vitest";
import { createInstanceLifecycleRegistry } from "../../src/ai/instances/lifecycle.ts";
import {
	openBoundedProviderStream,
	ProviderStreamBoundaryError,
} from "../../src/ai/providers/streaming.ts";
import type {
	ProviderHttpBroker,
	ProviderStreamSink,
} from "../../src/plugins/broker/provider-http.ts";

function controlledStream(streamId: string) {
	const physical = Promise.withResolvers<void>();
	const messages: string[] = [];
	let deliver: ProviderStreamSink | undefined;
	let cancels = 0;
	const signal = new AbortController().signal;
	const endpoint = "https://provider.example.invalid/v1/responses";
	const broker: ProviderHttpBroker = {
		async execute() {
			throw new Error("This fixture admits streams only");
		},
		stream(_profile, _candidate, _binding, _reference, _credential, _signal, sink) {
			deliver = sink;
			return {
				response: Promise.resolve({ status: 200, headers: [], streamId }),
				completion: physical.promise,
				start() {},
				cancel() {
					cancels++;
				},
			};
		},
		close() {},
	};
	const stream = openBoundedProviderStream(
		broker,
		[
			"responses-api-v1",
			{ method: "POST", url: endpoint },
			{ endpoint },
			"00000000000000000000000001",
			{ ownerKind: "provider", ownerId: "00000000000000000000000002", kind: "provider-key" },
			signal,
		],
		async (notification) => {
			assert.equal(notification.method, "host/stream.chunk");
			const { params } = notification;
			assert.equal(params.error, undefined);
			messages.push(params.streamId);
		},
	);
	return {
		stream,
		messages,
		cancels: () => cancels,
		settle: physical.resolve,
		async deliverTerminal() {
			assert.ok(deliver);
			await deliver(
				{
					jsonrpc: "2.0",
					method: "host/stream.chunk",
					params: { streamId, sequence: 0, base64: "", done: true },
				},
				signal,
			);
			physical.resolve();
		},
	};
}

type Instance = Readonly<{ id: string; generation: number }>;

it("joins a cancelled provider transport while its same-ID replacement completes", async () => {
	const previous: Instance = Object.freeze({ id: "provider", generation: 1 });
	const replacement: Instance = Object.freeze({ id: "provider", generation: 2 });
	const original = controlledStream("00000000000000000000000003");
	const current = controlledStream("00000000000000000000000004");
	const streams = new Map([
		[previous, original],
		[replacement, current],
	]);
	const registry = createInstanceLifecycleRegistry<Instance>();
	registry.registerBeforeRemove("provider", async (instance) => {
		const own = streams.get(instance);
		assert.ok(own);
		own.stream.cancel();
		await assert.rejects(own.stream.completion, ProviderStreamBoundaryError);
	});

	let removal: Promise<readonly string[]> | undefined;
	let removed = false;
	try {
		await Promise.all([original.stream.response, current.stream.response]);
		original.stream.start();
		current.stream.start();
		removal = registry.beforeRemove(previous).finally(() => {
			removed = true;
		});
		void removal.catch(() => {});
		assert.equal(original.cancels(), 1);
		assert.equal(current.cancels(), 0);

		await current.deliverTerminal();
		await current.stream.completion;
		assert.deepEqual(current.messages, ["00000000000000000000000004"]);
		await nextTurn();
		assert.equal(removed, false, "retirement must wait for the original transport");
		assert.equal(original.cancels(), 1);
		assert.equal(current.cancels(), 0);

		original.settle();
		assert.deepEqual(await removal, []);
		assert.equal(original.cancels(), 1);
	} finally {
		original.settle();
		current.settle();
		await Promise.allSettled([original.stream.completion, current.stream.completion, removal]);
	}
});
