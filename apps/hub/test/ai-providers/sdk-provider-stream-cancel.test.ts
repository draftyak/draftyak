import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import { parseHostResult } from "@draftyak/protocol/host-channel";
import { hostFetch } from "@draftyak/sdk/fetch";
import { memoryHost } from "@draftyak/sdk/host";
import { it } from "vitest";
import {
	openBoundedProviderStream,
	ProviderStreamBoundaryError,
} from "../../src/ai/providers/streaming.ts";
import type {
	ProviderHttpBroker,
	ProviderHttpStream,
	ProviderStreamSink,
} from "../../src/plugins/broker/provider-http.ts";

const streamId = "00000000000000000000000003";
const endpoint = "https://provider.example.invalid/v1/responses";

it("keeps the original provider transport joined after SDK body cancellation", async () => {
	const physical = Promise.withResolvers<void>();
	const caller = new AbortController();
	let stream: ProviderHttpStream | undefined;
	let receive: ProviderStreamSink | undefined;
	let requestSignal: AbortSignal | undefined;
	let cancels = 0;
	const broker: ProviderHttpBroker = {
		async execute() {
			throw new Error("This fixture admits streams only");
		},
		stream(_profile, _candidate, _binding, _reference, _credential, _signal, sink) {
			receive = sink;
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
	const host = memoryHost(() => {
		throw new Error("The fixture supplies an explicit provider request bridge");
	});
	host.request = async (method, _params, options) => {
		assert.equal(method, "host/fetch");
		const signal = options?.signal;
		assert.ok(signal);
		requestSignal = signal;
		stream = openBoundedProviderStream(
			broker,
			[
				"responses-api-v1",
				{ method: "POST", url: endpoint },
				{ endpoint },
				"00000000000000000000000001",
				{ ownerKind: "provider", ownerId: "00000000000000000000000002", kind: "provider-key" },
				signal,
			],
			async (notification) => host.notify(notification),
		);
		return parseHostResult(method, await stream.response);
	};

	try {
		const fetch = hostFetch(host, caller.signal);
		const response = await fetch(endpoint, { method: "POST", stream: true });
		assert.ok(response.body && requestSignal && receive && stream);
		stream.start();
		const reader = response.body.getReader();
		await receive(
			{
				jsonrpc: "2.0",
				method: "host/stream.chunk",
				params: { streamId, sequence: 0, base64: "YQ", done: false },
			},
			requestSignal,
		);
		const first = await reader.read();
		assert.equal(first.done, false);
		assert.equal(new TextDecoder().decode(first.value), "a");

		let joined = false;
		const completion = assert
			.rejects(stream.completion, ProviderStreamBoundaryError)
			.finally(() => {
				joined = true;
			});
		void completion.catch(() => {});
		await reader.cancel();
		assert.equal(cancels, 1, "body cancellation must cancel the original provider transport");
		assert.equal(caller.signal.aborted, false);
		assert.equal(requestSignal.aborted, true);

		await assert.rejects(
			receive(
				{
					jsonrpc: "2.0",
					method: "host/stream.chunk",
					params: { streamId, sequence: 1, base64: "", done: true },
				},
				requestSignal,
			),
			ProviderStreamBoundaryError,
		);
		await nextTurn();
		assert.equal(joined, false, "SDK cancellation must preserve the original completion");
		assert.equal(cancels, 1);
		physical.resolve();
		await completion;
	} finally {
		host.close();
		stream?.cancel();
		physical.resolve();
		await stream?.completion.catch(() => {});
	}
});
