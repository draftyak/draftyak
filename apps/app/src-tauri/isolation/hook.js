(() => {
	// biome-ignore lint/suspicious/noRedundantUseStrict: The isolation document loads this as a classic script.
	"use strict";
	const refuse = () => {
		throw new Error("SHELL_IPC_FORBIDDEN");
	};
	const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
	const has = (body, ...names) => {
		const keys = Object.keys(body);
		return keys.length === names.length && names.every((name) => keys.includes(name));
	};
	const matches = (value, form) => typeof value === "string" && form.test(value);

	// What the page may ask of the app. Native code checks the window and all of it again.
	const MAIN = {
		shell_retry: (body) => has(body),
		shell_select_mode: (body) =>
			has(body, "mode") && (body.mode === "hub" || body.mode === "connect"),
		shell_state: (body) => has(body),
		shell_watch: (body) => has(body, "channel") && matches(body.channel, /^__CHANNEL__:\d{1,10}$/),
	};

	window.__TAURI_ISOLATION_HOOK__ = (message) => {
		if (!isObject(message) || !isObject(message.payload)) return refuse();
		if (typeof message.cmd !== "string" || !Object.hasOwn(MAIN, message.cmd)) return refuse();
		return MAIN[message.cmd](message.payload) ? message : refuse();
	};
})();
