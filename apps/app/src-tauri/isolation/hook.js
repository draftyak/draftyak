(() => {
	// biome-ignore lint/suspicious/noRedundantUseStrict: The isolation document loads this as a classic script.
	"use strict";
	const refuse = () => {
		throw new Error("SHELL_IPC_FORBIDDEN");
	};
	const CHANNEL = /^__CHANNEL__:\d{1,10}$/;
	const ID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
	/** Where a further page starts: a cursor, a record or the number of a draft's revision. */
	const POSITION = /^(?:(?:\d{1,16}\.)?[0-7][0-9A-HJKMNP-TV-Z]{25}|\d{1,15})$/;
	const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
	const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
	const has = (body, ...names) => {
		const keys = Object.keys(body);
		return keys.length === names.length && names.every((name) => keys.includes(name));
	};
	const holds = (values, limit, accepts) => {
		if (!isObject(values)) return false;
		const entries = Object.entries(values);
		return (
			entries.length <= limit &&
			entries.every(([name, value]) => NAME.test(name) && accepts(value, name))
		);
	};
	const matches = (value, form) => typeof value === "string" && form.test(value);
	const isNullOr = (value, form) => value === null || matches(value, form);
	const isSerial = (value) => Number.isSafeInteger(value) && value >= 0;
	const isText = (value, limit = 4096) => typeof value === "string" && value.length <= limit;
	// A model provider's key is the one typed text that may be longer.
	const isTyped = (value, name) => isText(value, name === "key" ? 8192 : 4096);
	const isBoolean = (value) => typeof value === "boolean";

	// What each document may ask of the app. Native code checks the window and all of it again.
	const MAIN = {
		admin_open: (body) =>
			(has(body, "ids", "kind") || has(body, "ids", "kind", "preset")) &&
			matches(body.kind, /^[a-z.-]{1,64}$/) &&
			Array.isArray(body.ids) &&
			body.ids.length <= 2 &&
			body.ids.every((id) => matches(id, ID)) &&
			(!Object.hasOwn(body, "preset") || ["desktop", "mobile", "cli"].includes(body.preset)),
		backup_choose: (body) => has(body),
		backup_start: (body) => has(body),
		backup_state: (body) => has(body),
		backup_stop: (body) => has(body),
		backup_watch: (body) => has(body, "channel") && matches(body.channel, CHANNEL),
		device_removal_open: (body) => has(body, "id") && matches(body.id, ID),
		hub_events: (body) =>
			has(body, "after", "channel") &&
			isNullOr(body.after, /^\p{ASCII}{0,512}$/u) &&
			matches(body.channel, CHANNEL),
		hub_events_stop: (body) => has(body),
		hub_request: (body) =>
			has(body, "before", "body", "id", "operation") &&
			isNullOr(body.before, POSITION) &&
			(body.body === null ||
				isText(body.body, body.operation === "saveDraftRevision" ? 1_048_576 : 4096)) &&
			isNullOr(body.id, ID) &&
			matches(body.operation, /^[A-Za-z-]{1,64}$/),
		open_link: (body) =>
			has(body, "host", "link", "message") &&
			matches(body.host, /^[a-z0-9._:[\]-]{1,254}$/) &&
			Number.isInteger(body.link) &&
			body.link >= 1 &&
			body.link <= 0xffffffff &&
			matches(body.message, ID),
		review_open: (body) => has(body, "id", "kind") && body.kind === "send" && matches(body.id, ID),
		shell_forget: (body) => has(body),
		shell_open_pairing: (body) => has(body),
		shell_open_restore: (body) => has(body),
		shell_open_setup: (body) => has(body),
		shell_retry: (body) => has(body),
		shell_select_mode: (body) =>
			has(body, "mode") && (body.mode === "hub" || body.mode === "connect"),
		shell_state: (body) => has(body),
		shell_watch: (body) => has(body, "channel") && matches(body.channel, CHANNEL),
		slack_tokens_open: (body) => has(body, "flow") && matches(body.flow, ID),
	};
	const APPROVAL = {
		panel_close: (body) => has(body, "serial") && isSerial(body.serial),
		panel_press: (body) =>
			has(body, "action", "checks", "serial", "typed") &&
			isSerial(body.serial) &&
			matches(body.action, NAME) &&
			holds(body.typed, 8, isTyped) &&
			holds(body.checks, 64, isBoolean),
	};
	// The document around this frame, which can't be changed by anything that it sends.
	const around = window.location?.ancestorOrigins;
	const isApproval =
		around?.length === 1 &&
		(around[0] === "https://approval.localhost" || around[0] === "approval://localhost");
	const allowed = isApproval ? APPROVAL : MAIN;

	window.__TAURI_ISOLATION_HOOK__ = (message) => {
		if (!isObject(message) || !isObject(message.payload)) return refuse();
		if (typeof message.cmd !== "string" || !Object.hasOwn(allowed, message.cmd)) return refuse();
		return allowed[message.cmd](message.payload) ? message : refuse();
	};
})();
