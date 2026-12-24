import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { canonicalize } from "@draftyak/protocol/jcs";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import {
	checkSiwcL2Error,
	parseSiwcAuthorizationBytes,
	type SiwcAuthorization,
} from "../../../packages/protocol-siwc/src/siwc-l2.ts";
import type { AdminOpResult } from "../../hub/src/index.ts";
import {
	type SiwcAskingDevice,
	SiwcSubjectRefused,
	siwcConnectSubject,
} from "../src/connect-subject.ts";
import { recordSiwcState, type SiwcStateChange } from "../src/registration.ts";
import { SIWC_CONNECT_KIND as KIND, type SiwcSignInFlow } from "../src/signin.ts";
import {
	type SiwcSignInWindow,
	siwcAuthorizationRoute,
	siwcSignInWindow,
} from "../src/signin-window.ts";
import { ApprovalWindow, deviceFacts, type PendingOp } from "./support/approval-window.ts";
import { MANUAL_CLOCK_START } from "./support/manual-clock.ts";
import {
	API_KEY_AUTH,
	browse,
	cliSignIn,
	closeSharedFront,
	type DeviceCaller,
	type Devices,
	type Harness,
	harness,
	openUrl,
	type Ran,
	run,
	SIGN_IN_AUTH,
	ulid,
} from "./support/sign-in-harness.ts";
import {
	SIWC_AUTH_ACCOUNT,
	SIWC_AUTH_NO_PLAN,
	SIWC_AUTH_PATHS,
} from "./support/siwc-auth-front.ts";

let h: Harness;
let devices: Devices;
let window: SiwcSignInWindow;
let approvals: ApprovalWindow;

async function openHub(options: { callbackPort?: number } = {}): Promise<void> {
	h = await harness({ ...options, devices: true });
	devices = h.devices as Devices;
	window = siwcSignInWindow(h.signIn, h.instances, { mode: "sidecar", device: deviceFacts(h.f) });
	approvals = new ApprovalWindow(h.f);
	approvals.registerAdminSubject(KIND, window.subjects[KIND]);
}
beforeEach(() => openHub());
afterEach(() => h.close());
afterAll(closeSharedFront);

const ask = (): PendingOp => approvals.open(devices.approverId, KIND, [h.instance]);

/** The approval of a pending op by the device that asked for it. */
const approve = (
	{ id, kind, ids, requestedBy: device, subject }: PendingOp,
	options: { browse?: () => Promise<unknown>; signal?: AbortSignal } = {},
): Promise<Ran> =>
	run(h, { kind: "device", id, device, subject }, { ids, opKind: kind, ...options });
const lastOp = (): string => h.opIds.at(-1) ?? "";

/** The route's answer in M1.29's form: the sign-in, or the code of a refusal with its own status. */
function authorization(id: string, device: string): SiwcAuthorization | string {
	const { status, body } = window.authorization(id, device);
	expect(Object.isFrozen(body)).toBe(true);
	if (!("code" in body)) {
		expect(status).toBe(200);
		return parseSiwcAuthorizationBytes(id, Buffer.from(canonicalize(body)));
	}
	expect(checkSiwcL2Error(body, status)).toBe(true);
	return body.code;
}
function openSignIn(id = lastOp()): SiwcAuthorization {
	const answer = authorization(id, devices.approverId);
	if (typeof answer === "string") throw new Error(`the sign-in isn't open: ${answer}`);
	return answer;
}
/** The desktop app's part: it reads the route once the approval is in, and opens that address. */
const browseIt = () => browse(h, openSignIn().authorizationUrl);

function refusal(work: () => unknown): SiwcSubjectRefused {
	try {
		work();
	} catch (error) {
		if (error instanceof SiwcSubjectRefused) return error;
		throw error;
	}
	throw new Error("nothing was refused");
}
// Every listener waits on the clock as it opens, so no wait means no listener opened.
function expectNothingOpened(): void {
	expect([h.front.requests.length, h.clock.waits.length]).toEqual([0, 0]);
	expect(h.gate.holder(h.instance)).toBeUndefined();
}
const state = (change: SiwcStateChange): void => {
	h.f.store.write((tx) => recordSiwcState(tx, h.instance, change));
};
const done = (notice: string): AdminOpResult => ({
	ok: true,
	ownerAction: false,
	notices: [notice],
});

it("signs in from the desktop app, then turns plan usage on", async () => {
	h.fake.enqueueConsent({ kind: "withhold", scopes: SIWC_AUTH_NO_PLAN });
	const first = ask();
	expect(first.subject).toEqual({
		instance: h.instance,
		name: "ChatGPT plan",
		flow: "hub",
		enablePlan: false,
		account: null,
	});
	const off = await approve(first, { browse: browseIt });
	expect(off.result).toEqual(done("Signed in with ChatGPT. ChatGPT plan usage is off."));
	const second = ask();
	expect(second.subject).toEqual({
		instance: h.instance,
		name: "ChatGPT plan",
		flow: "hub",
		enablePlan: true,
		account: SIWC_AUTH_ACCOUNT.email,
	});
	let url = "";
	const on = await approve(second, {
		browse: () => {
			url = openSignIn().authorizationUrl;
			return browseIt();
		},
	});
	expect(url.endsWith("&prompt=consent")).toBe(true);
	expect(on.result).toEqual(done("Signed in with ChatGPT. ChatGPT plan usage is on."));
	expect(ask().subject).toMatchObject({ enablePlan: false, account: SIWC_AUTH_ACCOUNT.email });
	// The digest the approver signs covers exactly these bytes.
	const text = `{"account":null,"enablePlan":false,"flow":"hub","instance":"${h.instance}","name":"ChatGPT plan"}`;
	expect(canonicalize(first.subject)).toBe(text);
	expect(first.digest).toBe(createHash("sha256").update(text).digest("hex"));
	expect(Object.isFrozen(first.subject)).toBe(true);
});

it("reviews the instance's own name and its saved account and plan usage", async () => {
	const other = ulid();
	h.instances.lookup.set(other, { name: "Work plan", auth: SIGN_IN_AUTH });
	await cliSignIn(h);
	const saved = (): unknown => ask().subject;
	expect(saved()).toMatchObject({ enablePlan: false, account: SIWC_AUTH_ACCOUNT.email });
	state({ planUsage: "off" });
	expect(saved()).toMatchObject({ enablePlan: true, account: SIWC_AUTH_ACCOUNT.email });
	state({ signIn: "signed-out", credential: null });
	expect(saved()).toMatchObject({ enablePlan: false, account: SIWC_AUTH_ACCOUNT.email });
	expect(approvals.open(devices.approverId, KIND, [other]).subject).toEqual({
		instance: other,
		name: "Work plan",
		flow: "hub",
		enablePlan: false,
		account: null,
	});
});

it("refuses anything but one sign-in instance as NOT_FOUND", () => {
	const keyed = ulid();
	h.instances.lookup.set(keyed, { name: "API key", auth: API_KEY_AUTH });
	h.instances.lookup.set("plan", { name: "ChatGPT plan", auth: SIGN_IN_AUTH });
	for (const ids of [[ulid()], [keyed], ["plan"], [h.instance, h.instance], []])
		expect(approvals.refusal(devices.approverId, KIND, ids)).toBe("NOT_FOUND");
	expect(approvals.records).toEqual([]);
	expectNothingOpened();
});

it("lets only the desktop app that runs the hub ask", () => {
	// The device is decided first: a refused one learns nothing of the instances.
	for (const id of [h.instance, ulid()])
		expect(approvals.refusal(devices.desktop, KIND, [id])).toBe("FORBIDDEN");
	const app = deviceFacts(h.f)(devices.approverId) as SiwcAskingDevice;
	expect(app).toMatchObject({ window: "sidecar", pairedEpoch: 0, confirmedEpoch: 0, epoch: 0 });
	const asked = (mode: "sidecar" | "service", device: SiwcAskingDevice | undefined) => () =>
		siwcConnectSubject({
			instances: h.instances,
			facts: h.signIn.facts,
			mode,
			device: () => device,
		})([h.instance], { device: devices.approverId });
	expect(asked("sidecar", app)()).toMatchObject({ flow: "hub" });
	for (const device of [
		undefined,
		{ ...app, window: "pairing" as const },
		{ ...app, revoked: true },
		{ ...app, confirmedEpoch: null },
		// After a restore, an earlier epoch's app counts again only once it bootstraps the hub anew.
		{ ...app, epoch: 1 },
		{ ...app, epoch: 1, confirmedEpoch: 1 },
	])
		expect(refusal(asked("sidecar", device)).code).toBe("FORBIDDEN");
	// A hub that runs as a service would need the documented transfer, which isn't here.
	expect(refusal(asked("service", app)).code).toBe("FORBIDDEN");
	expect(approvals.records).toEqual([]);
	expectNothingOpened();
});

it("refuses a review it can't read or show, without a word of why", () => {
	h.instances.lookup.set(h.instance, { name: "DYTEST\u202Eplan", auth: SIGN_IN_AUTH });
	expect(approvals.refusal(devices.approverId, KIND, [h.instance])).toBe("UNAVAILABLE");
	const failing = (): never => {
		throw new Error("DYTEST upstream");
	};
	const { instances } = h;
	const { facts } = h.signIn;
	const device = deviceFacts(h.f);
	h.instances.lookup.set(h.instance, { name: "ChatGPT plan", auth: SIGN_IN_AUTH });
	for (const broken of [
		{ facts: failing },
		{ facts: () => undefined },
		{ device: failing },
		{ instances: { describe: failing } },
	]) {
		const subject = siwcConnectSubject({ mode: "sidecar", instances, facts, device, ...broken });
		const error = refusal(() => subject([h.instance], { device: devices.approverId }));
		expect([error.code, error.message, error.cause]).toEqual([
			"UNAVAILABLE",
			"review subject refused: UNAVAILABLE",
			undefined,
		]);
	}
	expect(approvals.records).toEqual([]);
});

it("runs only what was reviewed: nothing opens once the account or the plan usage changed", async () => {
	const before = ask();
	await cliSignIn(h);
	const signedIn = ask();
	state({ planUsage: "off" });
	const seen = () => [h.front.requests.length, h.clock.waits.length];
	const sent = seen();
	const other = { ...ask().subject, account: "dytest-other@auth.draftyak.example" };
	for (const stale of [
		before,
		signedIn,
		{ ...before, subject: other },
		{ ...before, subject: {} },
	]) {
		expect((await approve(stale)).result).toEqual({
			ok: false,
			code: "SIGN_IN_STALE",
			notices: ["The sign-in changed since it was reviewed. Review it again. Nothing changed."],
		});
		expect(authorization(lastOp(), devices.approverId)).toBe("STALE");
	}
	expect(seen()).toEqual(sent);
	expect(h.gate.holder(h.instance)).toBeUndefined();
	const again = await approve(ask(), { browse: browseIt });
	expect(again.result).toEqual(done("Signed in with ChatGPT. ChatGPT plan usage is on."));
});

it("is refused to every other caller", () => {
	const callers: [DeviceCaller, string][] = [
		[devices.mobile, "CAPABILITY_MISSING"],
		[{ kind: "browser", id: ulid() }, "PEER_REFUSED"],
		[devices.pending, "DEVICE_PENDING"],
		[devices.revoked, "DEVICE_REVOKED"],
		[devices.drafting, "CAPABILITY_MISSING"],
	];
	for (const [caller, code] of callers)
		expect(approvals.refusal(caller, KIND, [h.instance])).toBe(code);
	expect(approvals.records).toEqual([]);
	expectNothingOpened();
});

it("gives the address only to the device that approved it, only while the sign-in is open", async () => {
	const ran = await approve(ask(), {
		browse: async () => {
			const id = lastOp();
			expect(openSignIn(id)).toEqual({
				id,
				authorizationUrl: openUrl(h),
				expiresAt: MANUAL_CLOCK_START + 300_000,
				remainingMs: 300_000,
			});
			for (const device of [devices.desktop, devices.mobile, ulid(), ""])
				expect(authorization(id, device)).toBe("NOT_FOUND");
			expect(authorization(ulid(), devices.approverId)).toBe("NOT_FOUND");
			h.clock.advance(0.25);
			expect(openSignIn(id).remainingMs).toBe(299_999);
			h.clock.advance(299_999.5);
			// The listener's own wait hasn't ended yet, but its time is over.
			expect(h.signIn.flow(id)?.state).toBe("open");
			expect(authorization(id, devices.approverId)).toBe("STALE");
			h.clock.advance(0.25);
			h.clock.fire();
		},
	});
	expect(ran.result).toMatchObject({ ok: false, code: "TIMEOUT" });
	expect(authorization(lastOp(), devices.approverId)).toBe("STALE");
	expect(authorization(lastOp(), devices.desktop)).toBe("NOT_FOUND");
	const controller = new AbortController();
	const exchanging = await approve(ask(), {
		signal: controller.signal,
		browse: async () => {
			h.front.answerNext({ hold: true });
			await browseIt();
			while ((await h.front.nextRequest()).target !== SIWC_AUTH_PATHS.token);
			expect(authorization(lastOp(), devices.approverId)).toBe("STALE");
			expect(authorization(lastOp(), devices.desktop)).toBe("NOT_FOUND");
			controller.abort();
		},
	});
	expect(exchanging.result).toMatchObject({ ok: false, code: "SIGN_IN_CANCELLED" });
	// A sign-in that the command line started belongs to no device.
	await cliSignIn(h);
	expect(h.signIn.flow(lastOp())).toEqual({ state: "closed" });
	expect(authorization(lastOp(), devices.approverId)).toBe("NOT_FOUND");
});

it("tells its approver that a sign-in is still starting", async () => {
	const released = Promise.withResolvers<void>();
	h.front.answerNext({ after: released.promise, status: 503 });
	const running = approve(ask());
	await h.front.nextRequest();
	expect(authorization(lastOp(), devices.approverId)).toBe("UNAVAILABLE");
	expect(authorization(lastOp(), devices.desktop)).toBe("NOT_FOUND");
	released.resolve();
	expect((await running).result).toMatchObject({ ok: false, code: "SIGN_IN_FAILED" });
	expect(authorization(lastOp(), devices.approverId)).toBe("STALE");
});

it("tells the approver of a second sign-in that it has ended, while the first stays open", async () => {
	const first = ask();
	const second = ask();
	const busy = {
		ok: false,
		code: "SIGN_IN_BUSY",
		notices: ["Another sign-in or disconnect is running. Try again when it ends."],
	};
	const ran = await approve(first, {
		browse: async () => {
			const open = openSignIn(first.id);
			expect((await approve(second)).result).toEqual(busy);
			expect(authorization(second.id, devices.approverId)).toBe("STALE");
			expect(authorization(second.id, devices.desktop)).toBe("NOT_FOUND");
			expect(openSignIn(first.id)).toEqual(open);
			await browse(h, open.authorizationUrl);
		},
	});
	expect(ran.result).toEqual(done("Signed in with ChatGPT. ChatGPT plan usage is on."));
	const release = h.gate.enter(h.instance, "disconnect");
	const third = ask();
	expect((await approve(third)).result).toEqual(busy);
	expect(authorization(third.id, devices.approverId)).toBe("STALE");
	expect(authorization(third.id, devices.desktop)).toBe("NOT_FOUND");
	release?.();
});

it("tells its approver for ten minutes that another program holds the port", async () => {
	await h.close();
	const holder = createServer();
	await new Promise<void>((resolve) => holder.listen({ host: "127.0.0.1", port: 0 }, resolve));
	const address = holder.address();
	await openHub({
		callbackPort: address !== null && typeof address === "object" ? address.port : 0,
	});
	expect((await approve(ask())).result).toMatchObject({ ok: false, code: "PORT_IN_USE" });
	h.clock.advance(599_999);
	expect(authorization(lastOp(), devices.approverId)).toBe("PORT_IN_USE");
	expect(authorization(lastOp(), devices.desktop)).toBe("NOT_FOUND");
	h.clock.advance(1);
	expect(authorization(lastOp(), devices.approverId)).toBe("NOT_FOUND");
	await new Promise<void>((resolve) => holder.close(() => resolve()));
});

it("answers nothing outside M1.29's form", () => {
	const id = ulid();
	const device = ulid();
	const actor = { kind: "device", id: device } as const;
	const open: SiwcSignInFlow = {
		state: "open",
		authorizationUrl: "https://auth.openai.com/api/accounts/authorize?client_id=DYTEST",
		expiresAt: 1,
		remainingMs: () => 1,
		actor,
		enablePlan: false,
	};
	const answer = (flow: SiwcSignInFlow) =>
		siwcAuthorizationRoute({ actor: () => actor, flow: () => flow })(id, device);
	expect(answer(open).status).toBe(200);
	for (const change of [
		{ authorizationUrl: "https://auth.draftyak.example/api/accounts/authorize?client_id=DYTEST" },
		{ expiresAt: -1 },
		{ remainingMs: () => 600_001 },
	])
		expect(answer({ ...open, ...change })).toEqual({ status: 503, body: { code: "UNAVAILABLE" } });
});
