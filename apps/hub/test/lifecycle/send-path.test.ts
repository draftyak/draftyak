import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import type { ClaimStamp } from "@draftyak/mime";
import type { CurrentSendSnapshotV1 } from "@draftyak/protocol/snapshot";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CredentialValue } from "../../src/credentials/vault.ts";
import { EventLog } from "../../src/events/log.ts";
import { newId } from "../../src/kernel/ids.ts";
import { MasterKey } from "../../src/kernel/master-key.ts";
import { receiveSidecarInput } from "../../src/kernel/sidecar-input.ts";
import type { SendChannel, SendChannelParts } from "../../src/lifecycle/send-path.ts";
import { bindSidecarResumes } from "../../src/lifecycle/sidecar-resume.ts";
import { createHubLifecycle } from "../../src/lifecycle/state.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { ApprovedItem } from "../outbox/claim-fixture.ts";
import type { FakeChannel as Channel, StartOptions } from "./send-path-fixture.ts";

/** What the tests note while the hub's own transport ends. */
const wire = vi.hoisted(() => ({ order: [] as string[], stuck: false }));
vi.mock("../../src/outbox/http-send.ts", async (importOriginal) => {
	const original = await importOriginal<typeof import("../../src/outbox/http-send.ts")>();
	return {
		...original,
		createNativeHttpSendTransport(
			...given: Parameters<typeof original.createNativeHttpSendTransport>
		) {
			const transport = original.createNativeHttpSendTransport(...given);
			return {
				...transport,
				drain(): Promise<void> {
					wire.order.push("transport drained");
					return wire.stuck ? new Promise(() => {}) : transport.drain();
				},
				close(): void {
					wire.order.push("transport closed");
					transport.close();
				},
			};
		},
	};
});

requireLoopbackNetworkGuard();
const { FakeChannel, MINUTE, SECOND, SendHub } = await import("./send-path-fixture.ts");
const { CredentialRefreshError } = await import("../../src/credentials/vault.ts");
const { renderNativeBuiltinSend } = await import("../../src/outbox/renderers/index.ts");
const { envelope, issue } = await import("../identity/challenges-fixture.ts");
const { approveOnce } = await import("../outbox/claim-fixture.ts");
const { credential, credentialOf } = await import("../outbox/claim-port-fixture.ts");
const { settle } = await import("../outbox/scheduler-fixture.ts");

let hub: Awaited<ReturnType<typeof SendHub.open>>;
beforeEach(async () => {
	Object.assign(wire, { order: [], stuck: false });
	hub = await SendHub.open();
});
afterEach(async () => {
	await hub.close();
});

function frame(value: unknown): Buffer {
	const body = Buffer.from(JSON.stringify(value), "utf8"),
		header = Buffer.alloc(4);
	header.writeUInt32BE(body.length);
	return Buffer.concat([header, body]);
}
const until = (moment: number): number => moment - hub.clock.wall;
function damage({ id }: ApprovedItem): void {
	hub.f.native.store.write((tx) =>
		tx.run("UPDATE main.outbox SET mac=? WHERE id=?", ["0".repeat(64), id]),
	);
}
/** Notes the end of each request and of the channel, and whether credentials can still be read. */
function noting(item: ApprovedItem): Required<Pick<StartOptions, "change" | "closed">> {
	let parts: SendChannelParts | undefined;
	const credentials = (): string => {
		try {
			parts?.store.write((tx) => parts?.vault.describeBindingInTransaction(tx, credentialOf(item)));
			return "credentials open";
		} catch {
			return "credentials locked";
		}
	};
	return {
		change(channel, given) {
			parts = given;
			return {
				...channel,
				sender: {
					async send(...order) {
						await channel.sender.send(...order);
						wire.order.push("request ended");
					},
				},
				close: () => void wire.order.push(`channel closed, ${credentials()}`),
			};
		},
		closed: () => void wire.order.push(`session closed, ${credentials()}`),
	};
}

describe("the running send path", () => {
	it.each(["at", "now"] as const)("sends an approved %s item once", async (kind) => {
		const item = await hub.approve(kind),
			run = await hub.start();
		await hub.pass(until(item.notBefore) - SECOND);
		expect(run.chat?.requests).toEqual([]);
		await hub.pass(2 * MINUTE);
		expect(run.chat?.requests).toEqual([item.id]);
		expect(hub.state(item)).toEqual({ state: "SENT", reason: null });
		expect(hub.attempts()).toEqual([{ outboxId: item.id, state: "SENT" }]);
		expect(run.errors).toEqual([]);

		await run.lifecycle.stop("shutdown");
		const next = await hub.start();
		await hub.pass(2 * MINUTE);
		expect(next.chat?.requests).toEqual([]);
	});

	it("never sends again what a stop cut off", async () => {
		const item = await hub.approve("now"),
			run = await hub.start();
		if (run.chat) run.chat.answer = undefined;
		await hub.pass(until(item.notBefore) + 5 * SECOND);
		expect(run.chat?.requests).toEqual([item.id]);
		expect(hub.state(item).state).toBe("SENDING");

		const stopped = run.lifecycle.stop("shutdown");
		void run.path.drain();
		await hub.pass(7 * SECOND);
		expect(hub.state(item).state).toBe("SENDING");
		await hub.pass(2 * SECOND);
		expect(await stopped).toMatchObject({ drained: true, outstanding: 0, failures: 0 });
		expect(run.chat?.closed).toBe(1);
		expect(hub.state(item).state).toBe("UNKNOWN");
		expect(hub.attempts()).toEqual([{ outboxId: item.id, state: "UNKNOWN" }]);

		const next = await hub.start();
		await hub.pass(2 * MINUTE);
		expect(next.chat?.requests).toEqual([]);
		expect(hub.state(item).state).toBe("UNKNOWN");
	});

	it.each([
		["ISSUED", "NEEDS_REAPPROVAL"],
		["REDEEMED", "NEEDS_REAPPROVAL"],
		["SENDING", "UNKNOWN"],
	] as const)("never sends again what a crash left %s", async (step, state) => {
		const item = await hub.approve("now");
		await hub.leave(item, step);
		expect(hub.state(item).state).toBe("SENDING");
		const run = await hub.start({ session: await hub.reopen() });
		expect(hub.state(item).state).toBe(state);
		expect(hub.attempts()).toEqual([{ outboxId: item.id, state }]);
		await hub.pass(2 * MINUTE);
		expect(run.chat?.requests).toEqual([]);
		expect(run.errors).toEqual([]);
	});

	it("sends for the other accounts when an item that was cut off can't end", async () => {
		const damaged = await hub.approve("now"),
			item = await hub.approve("at");
		await hub.leave(damaged, "SENDING");
		damage(damaged);
		const run = await hub.start({ session: await hub.reopen() });
		expect(run.errors).toEqual(["SEND_NOT_SETTLED"]);
		await hub.pass(until(item.notBefore) + 2 * MINUTE);
		expect(run.chat?.requests).toEqual([item.id]);
		expect(hub.state(item).state).toBe("SENT");
		expect(hub.state(damaged).state).toBe("SENDING");
		// It is tried again every minute, without another word.
		expect(run.errors).toEqual(["SEND_NOT_SETTLED"]);
	});

	it("starts only once the clock has caught up with a send that was cut off", async () => {
		const cut = await hub.approve("now"),
			item = await hub.approve("at");
		await hub.leave(cut, "SENDING");
		const session = await hub.reopen();
		hub.clock.wall -= 30 * SECOND;
		await expect(hub.start({ session })).rejects.toMatchObject({ code: "SEND_PATH_UNAVAILABLE" });
		await hub.pass(30 * SECOND);
		const run = await hub.start({ session });
		expect(hub.state(cut).state).toBe("UNKNOWN");
		await hub.pass(until(item.notBefore) + MINUTE);
		expect(run.chat?.requests).toEqual([item.id]);
		expect(run.errors).toEqual([]);
	});

	it("names an item that can't follow its send, and ends it once it can", async () => {
		const item = await hub.approve("now"),
			run = await hub.start();
		hub.alter(
			"CREATE TRIGGER dytest_fault BEFORE UPDATE ON outbox WHEN NEW.state='SENT' BEGIN SELECT RAISE(ABORT,'DYTEST fault'); END",
		);
		await hub.pass(until(item.notBefore) + 3 * MINUTE);
		expect(hub.attempts()).toEqual([{ outboxId: item.id, state: "SENT" }]);
		expect(hub.state(item).state).toBe("SENDING");
		expect(run.errors).toEqual(["SEND_NOT_SETTLED"]);
		hub.alter("DROP TRIGGER dytest_fault");
		await hub.pass(2 * MINUTE);
		expect(hub.state(item).state).toBe("SENT");
		expect(run.chat?.requests).toEqual([item.id]);
		expect(run.errors).toEqual(["SEND_NOT_SETTLED"]);
	});

	it("asks for a new approval after a sleep past the window", async () => {
		const item = await hub.approve("at"),
			run = await hub.start();
		hub.clock.advance(until(item.deliverBy) + MINUTE);
		await settle();
		await hub.pass(MINUTE);
		expect(run.chat?.requests).toEqual([]);
		expect(hub.state(item)).toEqual({ state: "NEEDS_REAPPROVAL", reason: "missed" });
	});

	it.each([
		["a new reply", "new_reply"],
		["a change of its channel", "channel_changed"],
	] as const)("asks for a new approval after %s", async (_, reason) => {
		const item = await hub.approve("at"),
			{ chat } = await hub.start();
		if (!chat) throw new Error("DYTEST channel missing");
		chat.found =
			reason === "new_reply"
				? { facts: "unchanged", newestInbound: `${Math.floor(hub.clock.wall / SECOND)}.000100` }
				: { facts: "changed", newestInbound: null };
		await hub.pass(until(item.notBefore) + MINUTE);
		expect(chat.reads.length).toBeGreaterThan(0);
		expect(chat.requests).toEqual([]);
		expect(hub.state(item)).toEqual({ state: "NEEDS_REAPPROVAL", reason });
		expect(hub.attempts()).toEqual([]);
	});

	it("ticks at once when the app reports that the machine woke up", async () => {
		const item = await hub.approve("at"),
			run = await hub.start(),
			stdin = new Readable({ read() {} }),
			input = receiveSidecarInput(stdin, { signal: new AbortController().signal }),
			key = { masterKey: randomBytes(32).toString("hex") };
		stdin.push(frame({ ...key, bootstrapSecret: randomBytes(16).toString("hex") }));
		await input.initialReady;
		input.takeInitial().masterKey.destroy();
		const bound = bindSidecarResumes(input, run.path.scheduler);
		await hub.pass(5 * SECOND);
		// The machine slept: its wall clock went on and no timer has ended.
		hub.clock.wall = item.notBefore;
		stdin.push(frame({ power: "resumed" }));
		await expect
			.poll(() => run.path.scheduler.status().lastTickWall, { timeout: 10_000 })
			.toBe(item.notBefore);
		await hub.pass(5 * SECOND);
		expect(run.chat?.requests).toEqual([item.id]);
		await input.dispose();
		await bound;
	});

	it("looks again at once after a change of an item or an account, and only then", async () => {
		const run = await hub.start(),
			tickedAt = () => run.path.scheduler.status().lastTickWall,
			looks = async (work: () => unknown): Promise<boolean> => {
				const changed = run.path.watch();
				hub.clock.advance(SECOND);
				await work();
				await settle();
				expect(tickedAt()).not.toBe(hub.clock.wall);
				changed();
				await settle();
				return tickedAt() === hub.clock.wall;
			};
		let item: ApprovedItem | undefined;
		expect(
			await looks(() => {
				const { accountDatabase } = hub.f;
				accountDatabase.write((scope) =>
					new EventLog(accountDatabase, Date.now).append(scope, {
						userId: newId(),
						accountId: null,
						dataClass: "gmail.content",
						kind: "devices.changed",
						ids: [newId()],
					}),
				);
			}),
		).toBe(false);
		expect(
			await looks(async () => {
				item = await hub.approve("now");
			}),
		).toBe(true);
		expect(await looks(() => {})).toBe(false);
		const { accountId } = item?.binding ?? expect.unreachable();
		expect(
			await looks(() =>
				hub.f.replaceAccount(accountId, (value) => ({ ...value, status: "paused" })),
			),
		).toBe(true);
	});

	it("looks again at once when an answer comes after its tick", async () => {
		const item = await hub.approve("now"),
			{ chat, path } = await hub.start();
		if (!chat) throw new Error("DYTEST channel missing");
		chat.answer = undefined;
		await hub.pass(until(item.notBefore) + 20 * SECOND);
		expect(chat.requests).toEqual([item.id]);
		hub.clock.advance(1);
		await settle();
		expect(path.scheduler.status().lastTickWall).toBeLessThan(hub.clock.wall);
		chat.respond();
		await settle(10);
		expect(hub.state(item).state).toBe("SENT");
		expect(path.scheduler.status().lastTickWall).toBe(hub.clock.wall);
	});

	it("claims nothing without a channel, and still ends what has expired", async () => {
		const item = await hub.approve("at"),
			waiting = await hub.propose("chat", hub.clock.wall + MINUTE),
			run = await hub.start({ empty: true });
		await hub.pass(until(item.notBefore) + MINUTE);
		expect(hub.state(item)).toEqual({ state: "SCHEDULED", reason: null });
		expect(hub.attempts()).toEqual([]);
		expect(run.path.holds()).toEqual([
			expect.objectContaining({ outboxId: item.id, kind: "account", scope: "item" }),
		]);
		await hub.pass(until(item.deliverBy) + MINUTE, 15 * SECOND);
		expect(hub.state(waiting)).toEqual({ state: "EXPIRED", reason: null });
		expect(hub.state(item)).toEqual({ state: "NEEDS_REAPPROVAL", reason: "missed" });
		expect(run.path.holds()).toEqual([]);
	});

	it("holds the items of a channel that can't be built, and sends those of the other one", async () => {
		const mail = await hub.approve("at", { channel: "email" }),
			item = await hub.approve("at"),
			run = await hub.start({
				email() {
					throw new Error("DYTEST-private");
				},
			});
		await hub.pass(until(item.notBefore) + MINUTE);
		expect(run.errors).toEqual(["SEND_CHANNEL_UNAVAILABLE"]);
		expect(run.chat?.requests).toEqual([item.id]);
		expect(run.path.holds()).toEqual([
			expect.objectContaining({ outboxId: mail.id, kind: "account", scope: "item" }),
		]);
		expect(hub.state(mail).state).toBe("SCHEDULED");
	});

	it.each(["issue", "modes", "refresh"])(
		"sends nothing through a channel whose %s can't be read",
		async (field) => {
			const item = await hub.approve("at"),
				run = await hub.start({
					change: (channel) =>
						Object.defineProperty({ ...channel }, field, {
							get() {
								throw new Error("DYTEST-private");
							},
						}),
				});
			await hub.pass(until(item.notBefore) + MINUTE);
			expect(run.errors).toEqual(["SEND_CHANNEL_UNAVAILABLE"]);
			expect(run.chat?.requests).toEqual([]);
			expect(run.path.holds()).toEqual([
				expect.objectContaining({ outboxId: item.id, kind: "account", scope: "item" }),
			]);
			expect(hub.state(item).state).toBe("SCHEDULED");
			await run.path.close();
			expect(run.chat?.closed).toBe(1);
		},
	);

	it("holds an item while its channel says that the account can't send", async () => {
		const item = await hub.approve("at");
		let mode: "full" | "unavailable" = "unavailable";
		const run = await hub.start({
			change: (channel) => ({ ...channel, modes: { mode: () => mode } }),
		});
		await hub.pass(until(item.notBefore) + MINUTE);
		expect(run.chat?.reads).toEqual([]);
		expect(run.path.holds()).toEqual([
			expect.objectContaining({ outboxId: item.id, kind: "account", scope: "item" }),
		]);
		// Nothing goes out, so nothing keeps the machine awake.
		expect(run.frames).toEqual([]);
		mode = "full";
		await hub.pass(MINUTE);
		expect(run.chat?.requests).toEqual([item.id]);
	});

	it("gets an account a new token before its claim", async () => {
		const item = await hub.approve("now"),
			owner = credentialOf(item),
			token = { kind: "slack-token", accessToken: "DYTEST-token", expiresAt: null } as const,
			refresh = vi.fn(async () => token),
			run = await hub.start({
				change(channel, { store, vault }) {
					store.write((tx) => {
						const { reference } = vault.describeBindingInTransaction(tx, owner);
						vault.replaceInTransaction(tx, reference, owner, {
							...token,
							expiresAt: item.notBefore + 30 * SECOND,
						});
					});
					return { ...channel, refresh };
				},
			});
		await hub.pass(until(item.notBefore) + MINUTE);
		expect(refresh).toHaveBeenCalledOnce();
		expect(run.chat?.requests).toEqual([item.id]);
	});

	it("sends nothing for an account whose plugin is switched off", async () => {
		const item = await hub.approve("at"),
			run = await hub.start();
		hub.plugins.switchOff("chat");
		await hub.pass(until(item.notBefore) + MINUTE);
		expect(run.chat?.requests).toEqual([]);
		expect(hub.attempts()).toEqual([]);
		expect(run.path.holds()).toEqual([
			expect.objectContaining({ outboxId: item.id, kind: "data", scope: "item" }),
		]);
		// Only the plugin was in the way.
		await hub.plugins.switchOn("chat");
		await hub.pass(MINUTE);
		expect(run.chat?.requests).toEqual([item.id]);
	});

	it("ends an account's items at once when its sign-in is lost, whoever signs in again", async () => {
		const item = await hub.approve("now"),
			later = await hub.approve("at", { laterMs: 5 * MINUTE }),
			owner = credentialOf(item);
		let signIn = (_expiresAt: number | null): void => {};
		const run = await hub.start({
			change(channel, { store, vault }) {
				const { reference } = store.write((tx) => vault.describeBindingInTransaction(tx, owner));
				signIn = (expiresAt) => {
					const token = { ...credential("chat"), expiresAt } as CredentialValue;
					store.write((tx) => vault.replaceInTransaction(tx, reference, owner, token));
				};
				signIn(item.notBefore + 30 * SECOND);
				return {
					...channel,
					refresh: async () => {
						throw new CredentialRefreshError("invalid_grant");
					},
				};
			},
		});
		await hub.pass(until(item.notBefore) + 5 * SECOND);
		const lost = { state: "NEEDS_REAPPROVAL", reason: "credential_lost" };
		expect(hub.state(item)).toEqual(lost);
		signIn(null);
		await hub.pass(until(later.notBefore) + MINUTE);
		expect(run.chat?.requests).toEqual([later.id]);
		expect(hub.state(item)).toEqual(lost);
	});

	it("lets a channel store its ticket in its own way", async () => {
		const item = await hub.approve("now"),
			issued: string[] = [],
			run = await hub.start({
				change: (channel, { attempts }) => ({
					...channel,
					issue(tx, { ticket }) {
						issued.push(ticket.outboxId);
						return attempts.insertInTransaction(tx, ticket);
					},
				}),
			});
		await hub.pass(until(item.notBefore) + MINUTE);
		expect(issued).toEqual([item.id]);
		expect(run.chat?.requests).toEqual([item.id]);
	});

	it("sends nothing that a policy of the hub denies", async () => {
		const item = await hub.approve("now"),
			allow = hub.policy;
		hub.policy = () => ({ kind: "deny", policies: ["DYTEST.policy"] });
		const run = await hub.start();
		await hub.pass(until(item.notBefore) + MINUTE);
		expect(run.chat?.requests).toEqual([]);
		expect(hub.attempts()).toEqual([]);
		hub.policy = allow;
		await hub.pass(MINUTE);
		expect(run.chat?.requests).toEqual([item.id]);
	});

	it("keeps sending for the other accounts when one has a damaged item", async () => {
		const damaged = await hub.approve("at"),
			item = await hub.approve("at");
		damage(damaged);
		const run = await hub.start();
		await hub.pass(until(item.notBefore) + MINUTE);
		expect(run.chat?.requests).toEqual([item.id]);
		expect(hub.state(damaged).state).toBe("SCHEDULED");
		expect(run.path.holds()).toContainEqual(
			expect.objectContaining({ accountId: damaged.binding.accountId, kind: "data" }),
		);
		expect(run.errors).toEqual(["SCHEDULER_STORE"]);
	});

	it("claims nothing in maintenance and tells the app nothing", async () => {
		const item = await hub.approve("now"),
			run = await hub.start(),
			told = [...run.frames],
			lease = await run.lifecycle.enterMaintenance();
		await hub.pass(MINUTE);
		expect(run.chat?.requests).toEqual([]);
		expect(run.frames).toEqual(told);
		lease.release();
		run.path.scheduler.wake();
		await hub.pass(5 * SECOND);
		expect(run.chat?.requests).toEqual([item.id]);
	});

	it("refuses to start with a key that isn't the store's", async () => {
		const other = new MasterKey(randomBytes(32));
		await expect(hub.start({ masterKey: other })).rejects.toMatchObject({
			code: "SEND_PATH_UNAVAILABLE",
			message: "SEND_PATH_UNAVAILABLE",
		});
		other.destroy();
	});

	it("locks what it has built when it can't start", async () => {
		const item = await hub.approve("now"),
			lifecycle = createHubLifecycle({ clock: hub.clock }),
			{ change, closed } = noting(item);
		await lifecycle.stop("shutdown");
		await expect(hub.start({ lifecycle, change })).rejects.toMatchObject({
			code: "SEND_PATH_UNAVAILABLE",
		});
		await settle();
		closed();
		expect(wire.order).toEqual([
			"channel closed, credentials open",
			"transport closed",
			"session closed, credentials locked",
		]);
	});
});

describe("a hub that gets another footer", () => {
	const REVIEWED = "DYTEST native footer";
	const LONGER = `${REVIEWED}\nDYTEST Road 1\nDYTEST Town`;
	interface Sent {
		readonly id: string;
		readonly body: Buffer;
		/** What the claim added to the message: its date, its Message-ID and its boundaries. */
		readonly stamp: ClaimStamp;
	}
	/** Starts the hub with this footer and returns what has left after a minute. */
	async function send(footer: string): Promise<Sent[]> {
		const channels: Channel[] = [],
			stamps = new Map<string, ClaimStamp>(),
			open = (parts: SendChannelParts): SendChannel => {
				const sender = new FakeChannel(parts);
				channels.push(sender);
				return {
					sender,
					hooks: sender.hooks,
					issue(tx, { ticket, stamp }) {
						stamps.set(ticket.outboxId, stamp);
						return parts.attempts.insertInTransaction(tx, ticket);
					},
				};
			};
		hub.setFooter(footer);
		const run = await hub.start({ email: open, change: (_, parts) => open(parts) });
		await hub.pass(MINUTE);
		await run.lifecycle.stop("shutdown");
		expect(run.errors).toEqual([]);
		return channels.flatMap(({ sent }) =>
			sent.map((each) => ({ ...each, stamp: stamps.get(each.id) ?? expect.unreachable() })),
		);
	}
	/** The request for a message as it was reviewed. */
	async function requestFor(snapshot: CurrentSendSnapshotV1, stamp: ClaimStamp): Promise<Buffer> {
		const { body } = await renderNativeBuiltinSend({
			snapshot,
			...(snapshot.kind === "email"
				? { profile: "gmail-v1", declaration: { render: "gmail-rfc5322" } }
				: { profile: "slack-v1", declaration: { render: "slack-postmessage" } }),
			stamp,
			attachments: [],
		});
		return Buffer.from(body);
	}
	/** The text in a request, with the line ends of a draft. */
	function textOf({ body }: Sent): string {
		const raw = body.toString();
		return raw.startsWith("{")
			? JSON.parse(raw).text
			: String(raw.split("\r\n\r\n")[3]).replaceAll("\r\n", "\n");
	}

	it.each([
		["a longer one", LONGER],
		["none", ""],
		// Slack gets five characters for each of these, which are more than a message can have.
		["one that is too long for a chat message", "&".repeat(10_000)],
	])("sends what was approved as it was reviewed (%s)", async (_name, footer) => {
		const items = [await hub.approve("at", { channel: "email" }), await hub.approve("at")],
			reviewed = new Map(items.map(({ id }) => [id, hub.stored(id).snapshot]));
		hub.clock.advance(until(Math.max(...items.map(({ notBefore }) => notBefore))));
		const sent = await send(footer);
		expect(sent.map(({ id }) => id).toSorted()).toEqual([...reviewed.keys()].toSorted());
		for (const each of sent) {
			const snapshot = reviewed.get(each.id) ?? expect.unreachable();
			expect(textOf(each)).toBe(`DYTEST draft body\n${REVIEWED}`);
			expect(each.body).toEqual(await requestFor(snapshot, each.stamp));
		}
		expect(await send(REVIEWED)).toEqual([]);
	});

	it.each([
		["a longer one", LONGER, `DYTEST draft body\n${LONGER}`, ["email", "chat"]],
		["none", "", "DYTEST draft body", ["chat", "email"]],
	] as const)(
		"leaves the footer of what waits alone, until it is asked for again (%s)",
		async (_name, footer, text, [one, other]) => {
			const { f } = hub,
				{ peer } = f.device,
				opened = await hub.propose(one),
				unopened = await hub.propose(other),
				replaced = await hub.propose(one),
				[open, old] = [issue(f, opened.id), issue(f, replaced.id)];
			hub.setFooter(footer);
			// Whether its approval was open already or not, the owner approves the text that is shown.
			await f.challenges.accept(peer, open.kind, envelope(f, open));
			expect(f.verifier.review(peer, unopened.id).snapshot.body.footer).toBe(REVIEWED);
			await approveOnce(f, unopened.id);

			const again = (chosen: string): string => {
				const { snapshot } = replaced.input,
					id = newId(hub.clock.wall),
					body = { ...snapshot.body, footer: chosen };
				f.target.propose(peer, { ...replaced.input, snapshot: { ...snapshot, outbox: id, body } });
				return id;
			};
			expect(() => again(REVIEWED)).toThrow(expect.objectContaining({ code: "POLICY_DENIED" }));
			const next = again(footer);
			expect(hub.state(replaced)).toEqual({ state: "SUPERSEDED", reason: null });
			await expect(f.challenges.accept(peer, old.kind, envelope(f, old))).rejects.toMatchObject({
				code: "STALE",
			});
			await approveOnce(f, next);

			const sent = await send(footer);
			expect(sent).toHaveLength(3);
			expect(Object.fromEntries(sent.map((each) => [each.id, textOf(each)]))).toEqual({
				[opened.id]: `DYTEST draft body\n${REVIEWED}`,
				[unopened.id]: `DYTEST draft body\n${REVIEWED}`,
				[next]: text,
			});
		},
	);
});

describe("the end of the send path", () => {
	it("waits for a running send, lets the machine sleep and locks its parts before the session", async () => {
		const item = await hub.approve("now"),
			run = await hub.start({
				...noting(item),
				keepAwake: async (untilMs) => void (untilMs ?? wire.order.push("machine may sleep")),
			});
		if (run.chat) run.chat.answer = undefined;
		await hub.pass(until(item.notBefore) + 5 * SECOND);
		expect(run.chat?.requests).toEqual([item.id]);
		expect(wire.order).toEqual([]);
		const closed = run.path.close();
		await hub.pass(9 * SECOND);
		await closed;
		expect(run.chat?.cut).toEqual([item.id]);
		await run.lifecycle.stop("shutdown");
		expect(wire.order).toEqual([
			"request ended",
			"transport drained",
			"machine may sleep",
			"channel closed, credentials open",
			"transport closed",
			"session closed, credentials locked",
		]);
	});

	it("goes on after ten seconds when a connection doesn't end", async () => {
		const item = await hub.approve("now"),
			{ path } = await hub.start(noting(item)),
			done = vi.fn();
		wire.stuck = true;
		void path.close().then(done);
		await settle();
		await hub.pass(9 * SECOND);
		expect(done).not.toHaveBeenCalled();
		await hub.pass(SECOND);
		expect(done).toHaveBeenCalled();
		expect(wire.order).toEqual([
			"transport drained",
			"channel closed, credentials open",
			"transport closed",
		]);
	});

	it("locks its parts and lets the session close when a channel's own end never comes", async () => {
		const item = await hub.approve("now"),
			{ change, closed } = noting(item),
			{ lifecycle } = await hub.start({
				closed,
				change(channel, parts) {
					const noted = change(channel, parts);
					return {
						...noted,
						close() {
							void noted.close?.();
							return new Promise(() => {});
						},
					};
				},
			}),
			done = vi.fn();
		void lifecycle.stop("shutdown").then(done);
		await settle(10);
		const before = ["transport drained", "channel closed, credentials open"];
		expect(wire.order).toEqual(before);
		await hub.pass(SECOND);
		expect(wire.order).toEqual([
			...before,
			"transport closed",
			"session closed, credentials locked",
		]);
		expect(done).toHaveBeenCalledWith(expect.objectContaining({ outstanding: 0, failures: 0 }));
	});
});

describe("keep-awake", () => {
	it("asks from five minutes before a send until its window ends, and ends with it", async () => {
		const item = await hub.approve("at", { laterMs: 10 * MINUTE }),
			run = await hub.start();
		await hub.pass(until(item.notBefore) - 5 * MINUTE - 1);
		expect(run.frames).toEqual([]);
		await hub.pass(1);
		expect(run.frames).toEqual([item.deliverBy]);

		const later = await hub.approve("at", { laterMs: 5 * MINUTE });
		run.path.scheduler.wake();
		await settle();
		expect(run.frames).toEqual([item.deliverBy, later.deliverBy]);

		await hub.pass(until(later.notBefore) + MINUTE);
		expect(run.chat?.requests).toEqual([item.id, later.id]);
		expect(run.frames).toEqual([item.deliverBy, later.deliverBy, null]);
	});

	it("ends with the window while a request is still open", async () => {
		const item = await hub.approve("at"),
			run = await hub.start();
		if (run.chat) run.chat.answer = undefined;
		await hub.pass(until(item.deliverBy) + MINUTE, 15 * SECOND);
		expect(run.chat?.requests).toEqual([item.id]);
		expect(run.chat?.cut).toEqual([]);
		expect(run.frames).toEqual([item.deliverBy, null]);
	});

	it("ends with the window while the outbox can't be read, which is named once", async () => {
		const item = await hub.approve("at"),
			run = await hub.start();
		expect(run.frames).toEqual([item.deliverBy]);
		hub.alter("DROP INDEX outbox_one_live_draft");
		await hub.pass(until(item.deliverBy) + MINUTE, 15 * SECOND);
		expect(run.frames).toEqual([item.deliverBy, null]);
		expect(run.errors).toEqual(["SCHEDULER_STORE"]);
		expect(run.chat?.requests).toEqual([]);
	});

	it("asks nothing for an item that can't go out", async () => {
		const item = await hub.approve("at"),
			run = await hub.start({ empty: true });
		await hub.pass(until(item.notBefore) + MINUTE);
		expect(run.path.holds()).toHaveLength(1);
		expect(run.frames).toEqual([]);
	});

	it("lets the machine sleep when the hub stops", async () => {
		const item = await hub.approve("at"),
			run = await hub.start();
		expect(run.frames).toEqual([item.deliverBy]);
		await run.lifecycle.stop("shutdown");
		expect(run.frames).toEqual([item.deliverBy, null]);
		run.path.scheduler.wake();
		await hub.pass(MINUTE);
		expect(run.frames).toEqual([item.deliverBy, null]);
		expect(run.chat?.requests).toEqual([]);
	});
});
