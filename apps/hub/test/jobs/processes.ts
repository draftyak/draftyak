import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { EVENT_MIGRATIONS, EventLog } from "../../src/events/log.ts";
import { WorkDatabase } from "../../src/jobs/database.ts";
import { JOB_MIGRATIONS, type Job, JobQueue } from "../../src/jobs/queue.ts";
import { MasterKey } from "../../src/kernel/master-key.ts";
import { HubStore } from "../../src/store/store.ts";
import { migrations, nativeBinding } from "../store/helpers.ts";
import { ACCOUNT, OWNER, REF } from "./fixture.ts";

export interface Reply {
	readonly id: number;
	readonly ok: boolean;
	readonly value?: unknown;
	readonly code?: string;
}

export class NativeChild {
	readonly process: ChildProcess;
	readonly closed: Promise<void>;
	readonly #pending = new Map<
		number,
		{ resolve: (reply: Reply) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
	>();
	#nextId = 0;
	#output = 0;
	constructor(dir: string) {
		this.process = spawn(
			process.execPath,
			[fileURLToPath(new URL("./fixtures/process-child.ts", import.meta.url))],
			{
				stdio: ["ignore", "pipe", "pipe", "ipc"],
				serialization: "advanced",
				windowsHide: true,
				env: { SystemRoot: process.env.SystemRoot, TEMP: dir, TMP: dir, NO_COLOR: "1" },
			},
		);
		this.process.stdout?.on("data", (chunk: Buffer) => {
			this.#output += chunk.length;
		});
		this.process.stderr?.on("data", (chunk: Buffer) => {
			this.#output += chunk.length;
		});
		this.process.on("message", (reply: Reply) => {
			const pending = this.#pending.get(reply.id);
			if (!pending) return;
			clearTimeout(pending.timer);
			this.#pending.delete(reply.id);
			pending.resolve(reply);
		});
		this.process.on("error", () => {
			for (const pending of this.#pending.values())
				pending.reject(new Error("Native child failed"));
		});
		this.closed = new Promise((resolve) => {
			this.process.once("close", () => {
				for (const pending of this.#pending.values()) {
					clearTimeout(pending.timer);
					pending.reject(new Error("Native child closed before reply"));
				}
				this.#pending.clear();
				resolve();
			});
		});
	}
	request(command: string, input: Record<string, unknown> = {}): Promise<Reply> {
		const id = ++this.#nextId;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#pending.delete(id);
				reject(new Error("Native child reply timed out"));
			}, 30_000);
			this.#pending.set(id, { resolve, reject, timer });
			this.process.send?.({ ...input, id, command });
		});
	}
	async kill(): Promise<void> {
		if (this.process.exitCode === null && this.process.signalCode === null)
			this.process.kill("SIGKILL");
		await this.closed;
		expect(this.#output).toBe(0);
	}
}

function removeFixture(dir: string): void {
	if (
		path.dirname(dir) !== realpathSync(os.tmpdir()) ||
		!path.basename(dir).startsWith("draftyak-job-process-") ||
		lstatSync(dir).isSymbolicLink() ||
		realpathSync(dir) !== dir
	)
		throw new Error("Fixture cleanup target refused");
	rmSync(dir, { recursive: true, force: true });
	expect(existsSync(dir)).toBe(false);
}

export interface ProcessFixture {
	readonly dir: string;
	readonly clock: { wall: number; monotonic: number };
	readonly store: HubStore;
	readonly database: WorkDatabase;
	readonly queue: JobQueue;
	child(wall?: number, monotonic?: number): Promise<NativeChild>;
	enqueue(jobId: string, accountId?: string, maxAttempts?: number): Job;
	job(jobId: string): Job | undefined;
	head(): number;
	reopen(): void;
	cleanup(): Promise<void>;
}

async function processFixture(): Promise<ProcessFixture> {
	const dir = realpathSync(
		mkdtempSync(path.join(realpathSync(os.tmpdir()), "draftyak-job-process-")),
	);
	const filename = path.join(dir, "jobs.db");
	const bytes = randomBytes(32);
	const key = new MasterKey(bytes);
	const stateDir = path.join(dir, "state");
	const registered = {
		audit: path.join(migrations, "audit"),
		jobs: JOB_MIGRATIONS,
		events: EVENT_MIGRATIONS,
		state: stateDir,
	};
	const clock = { wall: 1_000_000, monotonic: 50_000 };
	const children: NativeChild[] = [];
	let opened: HubStore | undefined;
	try {
		mkdirSync(stateDir);
		writeFileSync(
			path.join(stateDir, "0001_state.sql"),
			"CREATE TABLE process_state(id INTEGER PRIMARY KEY,value INTEGER NOT NULL) STRICT; INSERT INTO process_state VALUES(1,0);",
		);
		opened = new HubStore({
			filename,
			nativeBinding,
			masterKey: key,
			create: true,
			migrations: registered,
		});
		for (const namespace of ["audit", "jobs", "events", "state"]) await opened.migrate(namespace);
	} catch (error) {
		const errors = [error];
		try {
			opened?.close();
		} catch (closeError) {
			errors.push(closeError);
		}
		key.destroy();
		bytes.fill(0);
		try {
			removeFixture(dir);
		} catch (cleanupError) {
			errors.push(cleanupError);
		}
		throw new AggregateError(errors, "Native fixture initialization failed");
	}
	let store = opened;
	let database = new WorkDatabase(store);
	let queue = new JobQueue(database, new EventLog(database, () => clock.wall), {
		wallMs: () => clock.wall,
		monotonicMs: () => clock.monotonic,
	});
	return {
		dir,
		clock,
		get store() {
			return store;
		},
		get database() {
			return database;
		},
		get queue() {
			return queue;
		},
		async child(wall = clock.wall, monotonic = clock.monotonic): Promise<NativeChild> {
			const child = new NativeChild(dir);
			children.push(child);
			const copy = Buffer.from(bytes);
			try {
				const reply = await child.request("init", {
					filename,
					stateMigrations: stateDir,
					key: copy,
					wall,
					monotonic,
				});
				expect(reply.ok).toBe(true);
				expect((reply.value as { pid: number }).pid).toBe(child.process.pid);
			} finally {
				copy.fill(0);
			}
			return child;
		},
		enqueue(jobId: string, accountId = ACCOUNT, maxAttempts = 5): Job {
			return database.write((scope) =>
				queue.enqueue(scope, {
					id: jobId,
					accountId,
					ownerId: OWNER,
					kind: "sync",
					refId: REF,
					maxAttempts,
				}),
			);
		},
		job(jobId: string): Job | undefined {
			return database.write((scope) => queue.get(scope, jobId));
		},
		head(): number {
			return store.read(
				(sql) =>
					sql.get<{ n: number }>("SELECT last_seq AS n FROM main.event_meta WHERE singleton=1")
						?.n ?? -1,
			);
		},
		reopen(): void {
			store.close();
			store = new HubStore({ filename, nativeBinding, masterKey: key, migrations: registered });
			database = new WorkDatabase(store);
			queue = new JobQueue(database, new EventLog(database, () => clock.wall), {
				wallMs: () => clock.wall,
				monotonicMs: () => clock.monotonic,
			});
		},
		async cleanup(): Promise<void> {
			const errors: unknown[] = [];
			for (const result of await Promise.allSettled(children.map((child) => child.kill())))
				if (result.status === "rejected") errors.push(result.reason);
			try {
				store.close();
			} catch (error) {
				errors.push(error);
			}
			key.destroy();
			bytes.fill(0);
			try {
				removeFixture(dir);
			} catch (error) {
				errors.push(error);
			}
			if (errors.length) throw new AggregateError(errors, "Native fixture cleanup failed");
		},
	};
}

export async function withFixture(work: (fixture: ProcessFixture) => Promise<void>): Promise<void> {
	const fixture = await processFixture();
	try {
		await work(fixture);
	} finally {
		await fixture.cleanup();
	}
}

export async function claimed(
	child: NativeChild,
	accountId: string,
	jobId?: string,
): Promise<Job | null> {
	const reply = await child.request("claim", { accountId, jobId });
	expect(reply.ok).toBe(true);
	return reply.value as Job | null;
}
