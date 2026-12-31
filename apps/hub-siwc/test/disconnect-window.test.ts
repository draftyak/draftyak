import { createHash } from "node:crypto";
import { canonicalize } from "@draftyak/protocol/jcs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AdminOpResult } from "../../hub/src/index.ts";
import { closeFixture, fixture, type NativeFixture } from "../../hub/test/authz/native-fixture.ts";
import { SIWC_DISCONNECT_LINES } from "../src/credential.ts";
import type { SiwcAdminOp, SiwcTokenSink } from "../src/registration.ts";
import { createSiwcSignIn } from "../src/signin.ts";
import { ApprovalWindow, deviceFacts, type PendingOp } from "./support/approval-window.ts";
import { type ComposeSeam, openComposeSeam } from "./support/compose-seam.ts";
import { type DeviceCaller, type Devices, pairedDevices, ulid } from "./support/sign-in-harness.ts";
import {
	SIWC_AUTH_ACCOUNT,
	SIWC_AUTH_PATHS,
	type SiwcAuthFront,
} from "./support/siwc-auth-front.ts";

// The composition over the hub's own store, vault and devices, asked from the approval window.

// Records the ports the composition gives its sign-in, whose sink keeps a grant for a case.
vi.mock("../src/signin.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/signin.ts")>();
	return { ...actual, createSiwcSignIn: vi.fn(actual.createSiwcSignIn) };
});

const KIND = "ai.credential-disconnect";
let native: NativeFixture;
let devices: Devices;
let seam: ComposeSeam;
let front: SiwcAuthFront;
let approvals: ApprovalWindow;

beforeEach(async () => {
	native = await fixture();
	devices = await pairedDevices(native);
	seam = await openComposeSeam();
	const composition = await seam.compose();
	front = await seam.authFront();
	const window = composition.approvalWindow({ mode: "sidecar", device: deviceFacts(native) });
	approvals = new ApprovalWindow(native);
	approvals.registerAdminSubject(KIND, window.subjects[KIND]);
});
afterEach(async () => {
	await seam.close();
	await closeFixture(native);
});

const signedIn = () => {
	const sink = vi.mocked(createSiwcSignIn).mock.calls.at(-1)?.[0].sink as SiwcTokenSink;
	return seam.grant(sink, { instance: seam.instances.signIn });
};
/** The hub's call once the device that asked has approved the op. */
const approve = ({ id, kind, ids, requestedBy, subject }: PendingOp): Promise<AdminOpResult> =>
	front.net(async () => {
		const approval = { device: requestedBy, approvedAt: seam.clock.wallMs(), subject };
		const op: SiwcAdminOp = Object.freeze({ id, kind, ids, approval: Object.freeze(approval) });
		const { signal } = new AbortController();
		const run = await seam.adminOps.adminOps.get(kind)?.(op, Object.freeze({ signal }));
		if (run === undefined) throw new Error("DYTEST: no handler");
		return run.done;
	});
const actions = () =>
	seam.store.read((db) =>
		db
			.all<{ action: string; actor: string | null }>(
				"SELECT action, actor_id AS actor FROM main.audit_events ORDER BY seq",
			)
			.map(({ action, actor }) => [action, actor]),
	);
const revocations = (): number =>
	front.requests.filter(({ target }) => target === SIWC_AUTH_PATHS.revocation).length;

it("disconnects for a confirmed approver, recording the revocation before the deletion", async () => {
	const { signIn: instance } = seam.instances;
	const signed = await signedIn();
	// Unlike a sign-in, a disconnect isn't kept to the app that runs the hub.
	const op = approvals.open(devices.desktop, KIND, [instance]);
	const text = `{"account":"${SIWC_AUTH_ACCOUNT.email}","instance":"${instance}","name":"DYTEST plan"}`;
	expect(canonicalize(op.subject)).toBe(text);
	expect(op.digest).toBe(createHash("sha256").update(text).digest("hex"));
	expect(Object.isFrozen(op.subject)).toBe(true);
	const before = actions().length;
	expect(await approve(op)).toEqual({
		ok: true,
		ownerAction: false,
		notices: [SIWC_DISCONNECT_LINES.confirmed],
	});
	expect(actions().slice(before)).toEqual([
		["ai.credential.revocation_confirmed", devices.desktop],
		["credential.disconnected", devices.desktop],
	]);
	expect(revocations()).toBe(1);
	expect(seam.vault.peek(signed.reference)).toMatchObject({ status: "disconnected", value: null });
	expect(seam.row(instance)).toMatchObject({ signIn: "signed-out", credential: null });
});

it("leaves a sign-in that came after a review without an account", async () => {
	const { signIn: instance } = seam.instances;
	const op = approvals.open(devices.desktop, KIND, [instance]);
	expect(op.subject).toEqual({ instance, name: "DYTEST plan", account: null });
	const signed = await signedIn();
	const before = actions().length;
	expect(await approve(op)).toEqual({
		ok: false,
		code: "SIGN_IN_STALE",
		notices: [SIWC_DISCONNECT_LINES.stale],
	});
	expect(actions()).toHaveLength(before);
	expect(revocations()).toBe(0);
	expect(seam.vault.peek(signed.reference)).toMatchObject({ status: "active" });
	expect(seam.row(instance)).toMatchObject({ signIn: "signed-in", credential: signed.reference });
});

it("reviews the instance's own name and the account the hub knows", async () => {
	const { signIn: instance, apiKey } = seam.instances;
	const asked = (): unknown => approvals.open(devices.approverId, KIND, [instance]).subject;
	expect(asked()).toEqual({ instance, name: "DYTEST plan", account: null });
	await signedIn();
	expect(asked()).toEqual({ instance, name: "DYTEST plan", account: SIWC_AUTH_ACCOUNT.email });
	const kept = approvals.records.length;
	for (const ids of [[ulid()], [apiKey], ["plan"], [instance, instance], []])
		expect(approvals.refusal(devices.approverId, KIND, ids)).toBe("NOT_FOUND");
	expect(approvals.records).toHaveLength(kept);
});

it("is refused to every other caller", async () => {
	const { signIn: instance } = seam.instances;
	const signed = await signedIn();
	const callers: [DeviceCaller, string][] = [
		[devices.mobile, "CAPABILITY_MISSING"],
		[{ kind: "browser", id: ulid() }, "PEER_REFUSED"],
		[devices.pending, "DEVICE_PENDING"],
		[devices.revoked, "DEVICE_REVOKED"],
		[devices.drafting, "CAPABILITY_MISSING"],
	];
	for (const [caller, code] of callers)
		expect(approvals.refusal(caller, KIND, [instance])).toBe(code);
	expect(approvals.records).toEqual([]);
	expect(revocations()).toBe(0);
	expect(seam.vault.peek(signed.reference)).toMatchObject({ status: "active" });
	expect(seam.row(instance)).toMatchObject({ signIn: "signed-in" });
});
