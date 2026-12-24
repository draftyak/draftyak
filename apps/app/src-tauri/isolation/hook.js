(() => {
	// biome-ignore lint/suspicious/noRedundantUseStrict: The isolation document loads this as a classic script.
	"use strict";
	const refuse = () => {
		throw new Error("SHELL_IPC_FORBIDDEN");
	};
	const nothing = (names) => names.length === 0;
	const only = (name, accepts) => (names, body) =>
		names.length === 1 && names[0] === name && accepts(body[name]);
	const isMode = (mode) => mode === "hub" || mode === "connect";
	const isChannel = (channel) =>
		typeof channel === "string" && /^__CHANNEL__:\d{1,10}$/.test(channel);
	// What the arguments of each command have to be.
	const commands = {
		shell_retry: nothing,
		shell_select_mode: only("mode", isMode),
		shell_state: nothing,
		shell_watch: only("channel", isChannel),
	};
	window.__TAURI_ISOLATION_HOOK__ = (message) => {
		if (message === null || typeof message !== "object") return refuse();
		const { cmd, payload } = message;
		if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return refuse();
		if (typeof cmd !== "string" || !Object.hasOwn(commands, cmd)) return refuse();
		return commands[cmd](Object.keys(payload), payload) ? message : refuse();
	};
})();
