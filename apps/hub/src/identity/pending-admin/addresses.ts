import {
	AdminAdvertisedAddressesSubject,
	AdminBindAddressSubject,
	type OperationRequest,
} from "@draftyak/protocol/device-api";
import { jcsSha256 } from "@draftyak/protocol/hash";
import { STATEMENT_TTL_MS } from "@draftyak/protocol/statements";
import { Authorizer } from "../../authz/authorizer.ts";
import type { NativeDevicePeer } from "../../authz/native-peer.ts";
import { WorkDatabase } from "../../jobs/database.ts";
import type { Clock } from "../../kernel/clock.ts";
import { newId } from "../../kernel/ids.ts";
import type { HubSession } from "../../lifecycle/session.ts";
import { HubStore, type SqlReader } from "../../store/store.ts";
import { failure, refuse, sample } from "../challenges-support.ts";
import { advertisable, hostPort, readHostPort } from "../device-pairing/addresses.ts";
import {
	changeDeviceListeners,
	type DeviceListenerChange,
	deviceListenerGeneration,
	listenerChangePinScope,
} from "../device-pairing/listener-changes.ts";
import { type DeviceListeners, deviceListeners } from "../device-pairing/listener-record.ts";
import { freeOnThisComputer, onThisComputer } from "../device-pairing/this-computer.ts";
import type { AdminApprovals, AdminExecutor, AdminExecutors, ApprovalTarget } from "./approvals.ts";

export interface AddressApprovalParts {
	readonly session: HubSession;
	readonly authorizer: Authorizer;
	readonly approvals: AdminApprovals;
	readonly clock: Clock;
}
interface Wanted {
	readonly change: DeviceListenerChange;
	/** Undefined when the address was added before or would be the ninth, or the list is the same. */
	readonly subject: ApprovalTarget["subject"] | undefined;
	/** False for what this hub would refuse later: then nobody types a PIN for it. */
	readonly possible: boolean;
	readonly prepare?: () => Promise<void>;
}
interface AddressTarget extends ApprovalTarget {
	readonly pinScope: string;
}

const KINDS = ["access.bind-address-add", "access.advertised-addresses-set"] as const;
const read = HubStore.prototype.read;
const requireKind = Authorizer.prototype.requirePeerKind;

/** What was a right request when it was opened is an old one now, not a wrong one. */
function again<T>(work: () => T): T {
	try {
		return work();
	} catch (error) {
		const refusal = failure(error);
		if (refusal.code === "INVALID_REQUEST") refuse("STALE");
		throw refusal;
	}
}

/**
 * The owner's approval of one more address where the hub listens for devices, and of the addresses
 * that pairing codes name. It holds for the addresses as they were shown: any change of them ends
 * it. The listener opens after the change is saved, and lets nobody in without pairing.
 */
export function createAddressApprovals(parts: AddressApprovalParts): AdminExecutors {
	const { session, authorizer, approvals, clock } = parts;
	const { store, devices, identity } = session;
	const database = new WorkDatabase(store);

	const wanted = (
		request: OperationRequest,
		listeners: readonly string[],
		advertised: readonly string[],
	): Wanted => {
		if (request.kind === "access.bind-address-add") {
			const bind = readHostPort(request.address);
			const subject = { current: listeners, address: request.address };
			return {
				change: { kind: "bind", ...bind },
				subject: AdminBindAddressSubject.safeParse(subject).data,
				possible: onThisComputer(bind.address),
				async prepare() {
					if (!(await freeOnThisComputer(bind.address, bind.port))) refuse("STALE");
				},
			};
		}
		if (request.kind !== "access.advertised-addresses-set") return refuse("KIND_UNAVAILABLE");
		const { addresses } = request;
		const subject = { current: advertised, addresses };
		return {
			change: { kind: "advertise", addresses },
			subject: AdminAdvertisedAddressesSubject.safeParse(subject).data,
			possible: addresses.length === 0 || advertisable(addresses, listeners, identity),
		};
	};
	const target = (peer: NativeDevicePeer, request: OperationRequest): AddressTarget => {
		const { epoch, binds, advertised } = read.call(store, (db: SqlReader) => {
			requireKind.call(authorizer, db, peer, request.kind);
			const state = devices.state(db);
			return { epoch: state.epoch, ...deviceListeners(db, state) };
		}) as DeviceListeners & { readonly epoch: number };
		const listeners = binds.map(({ address, port }) => hostPort(address, port));
		const { change, subject, possible, prepare } = wanted(request, listeners, advertised ?? []);
		if (!subject) return refuse("STALE");
		if (!possible) refuse("INVALID_REQUEST");
		return {
			// It refuses an address where this hub never listens.
			pinScope: listenerChangePinScope(epoch, change),
			subject,
			version: deviceListenerGeneration(session),
			write: (work) => database.write((scope) => work(scope, database.sql(scope))),
			...(prepare && { prepare }),
			apply(_scope, sql, _facts, pin) {
				changeDeviceListeners(session, sql, change, { kind: "device", peer }, pin);
			},
		};
	};
	const executor = (kind: (typeof KINDS)[number]): AdminExecutor => ({
		statement: "admin.v1",
		open(peer, request) {
			const { subject, version, pinScope } = target(peer, request);
			const at = sample(clock).wall;
			return approvals.add(
				{
					id: newId(at),
					kind,
					digest: jcsSha256(subject),
					version,
					expiresAt: at + STATEMENT_TTL_MS,
					refs: {},
					pinScope,
					target: (asking) => again(() => target(asking, request)),
				},
				subject,
			);
		},
		review: approvals.review,
	});
	return Object.freeze(KINDS.map((kind) => [kind, executor(kind)] as const));
}
