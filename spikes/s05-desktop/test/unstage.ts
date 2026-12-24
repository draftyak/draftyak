import { unstageSidecar } from "../tauri-app/scripts/stage-sidecar.ts";

// The heavy tier's global setup (vitest.config.ts): what stage-sidecar writes is removed before the
// first test file and after the last. A removal that fails throws, which fails the run.
export function setup(): void {
	unstageSidecar();
}

export function teardown(): void {
	unstageSidecar();
}
