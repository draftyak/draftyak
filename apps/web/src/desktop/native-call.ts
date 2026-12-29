import { Channel, type InvokeArgs, invoke } from "@tauri-apps/api/core";
import { asNativeCode } from "./call-failures.ts";
import { DesktopShellError } from "./desktop-bridge.ts";

/** The native app rejects with its fixed code as the whole reason; anything else has none. */
export async function callNative(command: string, args?: InvokeArgs): Promise<unknown> {
	try {
		return await (args === undefined ? invoke(command) : invoke(command, args));
	} catch (reason) {
		throw new DesktopShellError(asNativeCode(reason) ?? "SHELL_UNAVAILABLE");
	}
}

/** Calls back once the native app announces changes, and then for each one until it is stopped. */
export function watchNative(command: string, changed: () => void): () => void {
	let watching = true;
	const tell = (): void => {
		if (watching) changed();
	};
	const channel = new Channel<unknown>(tell);
	// Without this command nothing is announced, and the page has to ask by itself.
	void invoke(command, { channel }).then(tell, () => {});
	return () => {
		watching = false;
	};
}
