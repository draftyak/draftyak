import { isProxy } from "node:util/types";
import { MAX_LEASE_MS } from "@draftyak/protocol/channel-v1";
import { HOST_MAX_FRAME_BYTES } from "@draftyak/protocol/host-channel";
import { parseStrict } from "@draftyak/protocol/jcs";
import { MAX_INLINE_BYTES } from "@draftyak/protocol/normalized-change";
import type { ChannelListenContext } from "@draftyak/sdk/channel";
import type { HostSocket } from "@draftyak/sdk/context";
import type { HostChannel } from "@draftyak/sdk/host";
import type { ListenerScope } from "@draftyak/sdk/listener";
import { createSlackSocketProcessor, type SlackSocketProcessor } from "./socket-mode.ts";

const CONNECTIONS_URL = "https://slack.com/api/apps.connections.open";
const MAX_MESSAGES = 16;
const MAX_RECONNECTS = 3;
const RECONNECT_DELAY_MS = 1_000;

/** The call's own fetch opens the first connection; whatever outlives the call uses its listener. */
export type SlackListenContext = Pick<ChannelListenContext, "signal" | "fetch" | "listener">;
export interface SlackSocketLease {
	listen(leaseMs: number, context: SlackListenContext): Promise<Readonly<{ leaseMs: number }>>;
	close(): Promise<void>;
}

function invalid(): never {
	throw new Error("SLACK_LEASE_INVALID");
}
function aborted(): Error {
	return new Error("SLACK_LEASE_ABORTED");
}
function failed(): Error {
	return new Error("SLACK_LEASE_FAILED");
}
function fields(raw: unknown, names: readonly string[]): Record<string, unknown> {
	if (raw === null || typeof raw !== "object" || isProxy(raw)) invalid();
	const prototype = Object.getPrototypeOf(raw);
	if (prototype !== null && prototype !== Object.prototype) invalid();
	const copy: Record<string, unknown> = Object.create(null);
	for (const name of names) {
		const descriptor = Object.getOwnPropertyDescriptor(raw, name);
		if (descriptor === undefined) continue;
		if (!descriptor.enumerable || !("value" in descriptor)) invalid();
		copy[name] = descriptor.value;
	}
	return copy;
}
function isAborted(signal: AbortSignal): boolean {
	try {
		if (isProxy(signal)) invalid();
		return Reflect.get(AbortSignal.prototype, "aborted", signal) === true;
	} catch {
		return invalid();
	}
}
function onAbort(signal: AbortSignal, listener: () => void): () => void {
	Reflect.apply(EventTarget.prototype.addEventListener, signal, [
		"abort",
		listener,
		{ once: true },
	]);
	return () =>
		Reflect.apply(EventTarget.prototype.removeEventListener, signal, ["abort", listener]);
}
function slackUrl(raw: unknown): string {
	if (typeof raw !== "string" || raw.length > 8192) invalid();
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return invalid();
	}
	if (
		url.protocol !== "wss:" ||
		url.username !== "" ||
		url.password !== "" ||
		url.hash !== "" ||
		(url.port !== "" && url.port !== "443") ||
		(url.hostname !== "slack.com" && !url.hostname.endsWith(".slack.com")) ||
		url.hostname
			.split(".")
			.some((part) => part.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(part)) ||
		/[\s\\]/u.test(raw)
	)
		invalid();
	return raw;
}
async function connectionUrl(scope: Pick<ListenerScope, "signal" | "fetch">): Promise<string> {
	const response = await scope.fetch(CONNECTIONS_URL, { method: "POST", stream: false });
	if (
		!response.ok ||
		response.bodyRef !== undefined ||
		response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
			"application/json"
	)
		invalid();
	const reader = response.body?.getReader();
	if (!reader) invalid();
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	try {
		while (true) {
			const next = await reader.read();
			if (isAborted(scope.signal)) throw aborted();
			if (next.done) break;
			bytes += next.value.byteLength;
			if (bytes > MAX_INLINE_BYTES) invalid();
			chunks.push(next.value);
		}
		let value: unknown;
		try {
			value = parseStrict(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
		} catch {
			return invalid();
		}
		const result = fields(value, ["ok", "url", "error"]);
		if (result.ok !== true || Object.hasOwn(result, "error")) invalid();
		return slackUrl(result.url);
	} finally {
		void reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}

interface Connection {
	/** Each renewal hands over the same socket under its own listener. */
	socket: HostSocket;
	readonly abort: AbortController;
	readonly processor: SlackSocketProcessor;
	readonly queue: string[];
	stopped: boolean;
	count: number;
	bytes: number;
	delivery?: Promise<void>;
	closing?: Promise<void>;
}
interface Lease {
	phase: "opening" | "live" | "reconnecting" | "retiring";
	scope: ListenerScope;
	/** A renewal that the parent hasn't decided about yet. */
	next?: ListenerScope;
	cancelled: boolean;
	reconnects: number;
	connection?: Connection;
	opening?: Promise<void>;
	retiring?: Promise<void>;
	cancelDelay?: () => void;
	rejectCaller?: (error: Error) => void;
}

/** Cooperative child resources only. Native account, egress and lease authority stay with the parent. */
export function createSlackSocketLease(
	host: HostChannel,
	processSignal: AbortSignal,
): SlackSocketLease {
	if (isAborted(processSignal)) throw aborted();
	let terminal = false;
	let eof = false;
	let current: Lease | undefined;
	let unsubscribe: (() => void) | undefined;
	let removeProcessAbort = (): void => {};
	let closing: Promise<void> | undefined;
	const work = new Set<Promise<unknown>>();
	function track<T>(promise: Promise<T>): Promise<T> {
		work.add(promise);
		void promise.then(
			() => work.delete(promise),
			() => work.delete(promise),
		);
		return promise;
	}
	function active(lease: Lease): boolean {
		return !terminal && !lease.cancelled && current === lease && !isAborted(processSignal);
	}
	function remaining(lease: Lease): boolean {
		return active(lease) && !isAborted(lease.scope.signal);
	}
	function closeConnection(connection: Connection): Promise<void> {
		if (connection.closing) return connection.closing;
		connection.stopped = true;
		connection.processor.dispose();
		connection.queue.length = 0;
		connection.closing = (async () => {
			try {
				if (!eof) await connection.socket.close();
			} catch {
				// The parent owns remote cleanup when the channel/close refuses or the listener has ended.
			} finally {
				connection.abort.abort();
			}
		})();
		return connection.closing;
	}
	function retire(lease: Lease, reason: Error = aborted()): Promise<void> {
		if (lease.retiring) return lease.retiring;
		lease.cancelled = true;
		lease.phase = "retiring";
		lease.cancelDelay?.();
		lease.rejectCaller?.(reason);
		lease.retiring = (async () => {
			// A cancelled open remains accounted for until its SDK result/timeout.
			await lease.opening?.catch(() => {});
			if (lease.connection) await closeConnection(lease.connection);
			if (current === lease) current = undefined;
		})();
		return track(lease.retiring);
	}
	/** The lease lasts as long as its listener. */
	function follow(lease: Lease, scope: ListenerScope): void {
		lease.scope = scope;
		const ended = (): void => {
			// A renewal under way may be what ended this listener; the parent's decision tells.
			if (lease.scope === scope && !lease.next) void retire(lease);
		};
		if (isAborted(scope.signal)) ended();
		else onAbort(scope.signal, ended);
	}
	function delay(lease: Lease): Promise<boolean> {
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				lease.cancelDelay = undefined;
				resolve(remaining(lease));
			}, RECONNECT_DELAY_MS);
			lease.cancelDelay = () => {
				clearTimeout(timer);
				lease.cancelDelay = undefined;
				resolve(false);
			};
		});
	}
	async function connect(
		lease: Lease,
		handshake: Pick<ListenerScope, "signal" | "fetch"> = lease.scope,
	): Promise<void> {
		const opening = (async () => {
			const url = await connectionUrl(handshake);
			if (!active(lease)) throw aborted();
			const socket = await lease.scope.ws.open(url);
			const controller = new AbortController();
			const connection: Connection = {
				socket,
				abort: controller,
				processor: createSlackSocketProcessor(
					{ signal: controller.signal, changed: () => lease.scope.changed() },
					{ sendAck: (envelopeId) => connection.socket.sendAck(envelopeId) },
				),
				queue: [],
				stopped: false,
				count: 0,
				bytes: 0,
			};
			lease.connection = connection;
			socket.subscribe((data) => enqueue(lease, connection, data));
			if (!active(lease) || connection.stopped) throw aborted();
		})();
		lease.opening = opening;
		try {
			await opening;
		} finally {
			if (lease.opening === opening) lease.opening = undefined;
		}
	}
	function rotate(lease: Lease, connection: Connection): void {
		if (!remaining(lease) || lease.phase !== "live" || connection.stopped) return;
		lease.phase = "reconnecting";
		void track(
			(async () => {
				await closeConnection(connection);
				while (remaining(lease) && lease.reconnects < MAX_RECONNECTS) {
					lease.reconnects++;
					if (!(await delay(lease))) break;
					try {
						await connect(lease);
						if (!remaining(lease)) break;
						lease.phase = "live";
						if (lease.connection) drain(lease, lease.connection);
						return;
					} catch {
						if (lease.connection) await closeConnection(lease.connection);
					}
				}
				await retire(lease);
			})(),
		);
	}
	function drain(lease: Lease, connection: Connection): void {
		if (connection.delivery || connection.stopped) return;
		connection.delivery = track(
			(async () => {
				while (connection.queue.length && remaining(lease) && !connection.stopped) {
					const data = connection.queue.shift();
					if (data === undefined) break;
					try {
						await connection.processor.receive(data);
						if (!remaining(lease) || connection.stopped) break;
						const control = fields(parseStrict(data), ["type"]);
						if (control.type === "disconnect") {
							rotate(lease, connection);
							break;
						}
					} catch {
						rotate(lease, connection);
						break;
					} finally {
						connection.count--;
						connection.bytes -= Buffer.byteLength(data);
					}
				}
			})(),
		);
		void connection.delivery.then(() => {
			connection.delivery = undefined;
			if (connection.queue.length && remaining(lease) && !connection.stopped)
				drain(lease, connection);
		});
	}
	function enqueue(lease: Lease, connection: Connection, data: string): void {
		if (connection.stopped) return;
		const size = Buffer.byteLength(data);
		if (connection.count >= MAX_MESSAGES || connection.bytes + size > HOST_MAX_FRAME_BYTES) {
			connection.stopped = true;
			connection.processor.dispose();
			if (lease.phase === "live") void retire(lease);
			return;
		}
		connection.count++;
		connection.bytes += size;
		connection.queue.push(data);
		if (lease.phase === "live") drain(lease, connection);
	}
	/** Takes the open socket over from the listener that the parent replaces. */
	function renew(lease: Lease, next: ListenerScope): void {
		if (lease.phase !== "live" || lease.next) throw failed();
		const { connection } = lease;
		const socket = next.adopted.find(({ id }) => id === connection?.socket.id);
		if (!connection || !socket) {
			// The parent lists every socket that is still open, so the next call has to start anew.
			void retire(lease);
			throw failed();
		}
		lease.next = next;
		void next.committed
			.then(() => {
				lease.next = undefined;
				if (!active(lease)) return;
				lease.reconnects = 0;
				follow(lease, next);
				if (!active(lease) || connection.stopped) return;
				connection.socket = socket;
				socket.subscribe((data) => enqueue(lease, connection, data));
				drain(lease, connection);
			})
			.catch(() => {
				// The old listener goes on if the parent refuses the renewal before that one has ended.
				lease.next = undefined;
				if (isAborted(lease.scope.signal)) void retire(lease);
			});
	}
	/** Slack spreads its messages over all open sockets, so one that nobody reads has to go. */
	function closeUnread(scope: ListenerScope): void {
		void scope.committed.then(
			() => {
				for (const socket of scope.adopted)
					if (socket !== current?.connection?.socket || current.connection.stopped)
						void socket.close().catch(() => {});
			},
			() => {},
		);
	}
	function stop(channelEnded: boolean): Promise<void> {
		if (closing) return closing;
		terminal = true;
		eof ||= channelEnded;
		unsubscribe?.();
		unsubscribe = undefined;
		removeProcessAbort();
		closing = (async () => {
			if (eof) current?.connection?.abort.abort();
			if (current) await retire(current);
			await Promise.allSettled([...work]);
		})();
		return closing;
	}
	unsubscribe = host.subscribe(
		() => {},
		() => void stop(true),
	);
	removeProcessAbort = onAbort(processSignal, () => void stop(false));
	if (isAborted(processSignal)) void stop(false);
	return Object.freeze({
		async listen(
			leaseMs: number,
			context: SlackListenContext,
		): Promise<Readonly<{ leaseMs: number }>> {
			if (!Number.isSafeInteger(leaseMs) || leaseMs < 1_000 || leaseMs > MAX_LEASE_MS) invalid();
			const scope = context.listener;
			if (terminal || isAborted(processSignal) || isAborted(scope.signal)) throw aborted();
			if (current) {
				renew(current, scope);
				closeUnread(scope);
				return Object.freeze({ leaseMs });
			}
			const lease: Lease = { phase: "opening", scope, cancelled: false, reconnects: 0 };
			current = lease;
			const cancelled = new Promise<never>((_resolve, reject) => {
				lease.rejectCaller = reject;
			});
			// Until the call has answered, its cancellation ends the listener too.
			follow(lease, scope);
			closeUnread(scope);
			const opening = track(
				(async () => {
					try {
						await connect(lease, context);
						if (!remaining(lease)) throw aborted();
						lease.phase = "live";
						lease.rejectCaller = undefined;
						return Object.freeze({ leaseMs });
					} catch (error) {
						const wasCancelled = lease.cancelled || terminal || isAborted(processSignal);
						const reason = wasCancelled
							? aborted()
							: new Error(
									error instanceof Error && error.message === "SLACK_LEASE_INVALID"
										? "SLACK_LEASE_INVALID"
										: "SLACK_LEASE_FAILED",
								);
						await retire(lease, reason);
						throw reason;
					}
				})(),
			);
			return Promise.race([opening, cancelled]);
		},
		close: () => stop(false),
	});
}
