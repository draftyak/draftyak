// biome-ignore lint/suspicious/noRedundantUseStrict: The approval document loads this as a classic script.
"use strict";
{
	const REFRESH_MS = 5000;
	const SOON_MS = 1000;
	// A press that the app refuses outright gets no answer at all.
	const UNANSWERED_MS = 10_000;
	// Keys are copied from another window, so they stay while this one is left for that. Slack's
	// second token first has to be made there, which takes some minutes.
	const AWAY_MS = 300_000;
	// So long a form that took another one's place takes nothing. The app refuses its presses for
	// almost as long.
	const UNREAD_MS = 1200;
	const main = document.querySelector("main");
	// The number of the form on show: undefined at first, null after a failure.
	let serial;
	let form;
	let lastClock = "";
	let timer;
	let asking = false;
	let askAgain = false;
	let pressing = false;
	let busy = false;
	let blocked = false;
	let unread = false;
	let untilRead;
	// The controls of the form on show, by the names that the app gave them.
	const typed = new Map();
	const ticks = new Map();
	let buttons = [];
	let controls = 0;

	const make = (name, className, ...children) => {
		const element = document.createElement(name);
		if (className) element.className = className;
		element.append(...children);
		return element;
	};
	const withRole = (role, element) => {
		element.setAttribute("role", role);
		return element;
	};
	const directed = (dir, element) => {
		element.dir = dir;
		return element;
	};

	// Untrusted text comes as runs. Strings become text nodes; the rest name what can't be seen.
	const mark = (label) => directed("ltr", make("span", "mark", label));
	const markLabel = ({ mark: point, times, emptyLines, spaces }) => {
		if (emptyLines) return `${emptyLines} empty lines`;
		if (spaces) return spaces > 1 ? `${spaces} spaces` : "1 space";
		if (point === "U+0020") return `${times} spaces`;
		return times > 1 ? `${point} ×${times}` : point;
	};
	const fill = (element, runs) => {
		for (const run of runs) {
			element.append(typeof run === "string" ? run : mark(markLabel(run)));
		}
		return element;
	};
	const data = (runs) =>
		runs.length > 0 ? fill(make("bdi", "data"), runs) : make("span", "muted", "None");
	const exact = (runs) => directed("ltr", fill(make("bdi", "data exact"), runs));
	const message = (...children) => directed("auto", make("div", "message", ...children));

	const small = (...children) => make("small", "", ...children);
	const muted = (text) => make("p", "muted", text);
	const badge = ({ tone, label }) => make("span", `badge ${tone}`, label);
	const notice = ({ tone, text }) => make("p", `notice ${tone}`, text);
	const problem = (text) => withRole("alert", notice({ tone: "warning", text }));
	const rows = (list, className) =>
		make(
			"dl",
			className,
			...list.flatMap(({ label, value, note }) => [
				make("dt", "", label),
				make("dd", "", value, ...(note ? [small(note)] : [])),
			]),
		);
	const items = (list, render) =>
		make("ul", "", ...list.map((item) => make("li", "", ...render(item))));
	const heading = (title) => {
		const element = make("h1", "", title);
		element.tabIndex = -1;
		return element;
	};
	const part = (title, ...children) => make("div", "part", make("h3", "", title), ...children);
	const section = (title, ...children) => make("section", "", make("h2", "", title), ...children);

	const person = ({ address, decoded, badges }) => [
		exact(address),
		...badges.map(badge),
		...(decoded ? [small("Displays as ", exact(decoded))] : []),
	];
	const channel = ({ name, badges, rows: facts }) =>
		part("Channel", make("div", "", data(name), ...badges.map(badge)), rows(facts));
	const file = ({ name, badges, rows: facts }) => [
		data(name),
		...badges.map(badge),
		rows(facts, "codes"),
	];
	const flag = ({ code, label, severity, severityLabel, detail }) => [
		badge({ tone: severity === "info" ? "info" : "warning", label: severityLabel }),
		make("strong", "", label),
		...(detail ? [" ", data(detail)] : []),
		small(code),
	];
	const link = ({ address, label, place, badges }) => [
		exact(address),
		...badges.map(badge),
		...(label ? [small("The reader sees ", data(label))] : []),
		...(place === "footer" ? [small("In the footer")] : []),
	];
	const linkGroup = ({ host, links, more }) =>
		part(
			host ? exact([host.ascii]) : "Address that can't be read",
			...(host?.badges.length ? [make("div", "", ...host.badges.map(badge))] : []),
			...(host?.decoded ? [small("Displays as ", exact(host.decoded))] : []),
			items(links, link),
			...(more > 0 ? [muted(`And ${more} more to this host.`)] : []),
		);

	const edited = (name, runs) => {
		const label = name === "del" ? "Removed: " : "Added: ";
		return fill(make(name, "", make("span", "sr-only", label)), runs);
	};
	const span = ({ kind, text, characters }) => {
		if (kind === "skipped") return mark(`${characters} unchanged characters`);
		if (kind === "same") return fill(make("span"), text);
		return edited(kind === "removed" ? "del" : "ins", text);
	};
	const version = ({ title, saved }) => make("p", "", title, ...(saved ? [small(saved)] : []));
	const field = ({ label, removed, added }) =>
		part(
			label,
			...removed.map((text) => message(edited("del", text))),
			...added.map((text) => message(edited("ins", text))),
			...(removed.length + added.length === 0 ? [muted("Only the order changed.")] : []),
		);
	const changes = ({ kind, before, after, fields, body }) => {
		if (kind === "unavailable") return [muted("No earlier version came with this review.")];
		if (kind === "first") return [muted("This is the first saved version.")];
		return [
			version(before),
			version(after),
			...fields.map(field),
			...(body.length > 0 ? [part("Text", message(...body.map(span)))] : []),
			...(fields.length + body.length === 0 ? [muted("Nothing changed.")] : []),
		];
	};

	const state = withRole("status", make("div"));
	const timing = make("div");
	const review = (view) => [
		make("p", "", "Fingerprint ", make("strong", "exact", view.fingerprint)),
		...(view.testHub ? [notice({ tone: "warning", text: view.testHub })] : []),
		state,
		section(
			view.channel ? "Account and channel" : "Account and recipients",
			rows(view.account),
			...(view.from ? [part("From", items([view.from], person))] : []),
			...view.recipients.map(({ label, people }) => part(label, items(people, person))),
			...(view.channel ? [channel(view.channel)] : []),
		),
		section("When it is sent", timing),
		...(view.flags.length > 0
			? [section("Check before you approve", items(view.flags, flag))]
			: []),
		section(
			"Message",
			...(view.subject ? [part("Subject", make("div", "", data(view.subject)))] : []),
			part("Text", fill(message(), view.message.text)),
			...(view.message.footer
				? [part("Footer, on a new line after the text", fill(message(), view.message.footer))]
				: []),
			muted(view.message.size),
			...(view.message.note ? [muted(view.message.note)] : []),
		),
		...(view.links.length > 0 ? [section("Links", ...view.links.map(linkGroup))] : []),
		...(view.files.length > 0 ? [section("Attachments", items(view.files, file))] : []),
		section("Changes since the earlier version", ...changes(view.changes)),
		section("Details", rows(view.details, "codes")),
	];

	const working = withRole("status", make("p", "working"));
	const refused = make("div");
	const press = async (action) => {
		if (pressing || busy) return;
		const values = {};
		const checks = {};
		for (const [name, { control }] of typed) values[name] = control.value;
		for (const [name, { control }] of ticks) checks[name] = control.checked;
		forget();
		refused.replaceChildren();
		pressing = true;
		arrange();
		const pressed = serial;
		const patience = setTimeout(() => {
			pressing = false;
			arrange();
		}, UNANSWERED_MS);
		schedule();
		let refusal;
		try {
			await call("panel_press", { action, checks, serial: pressed, typed: values });
		} catch (error) {
			refusal = typeof error === "string" ? error : "PANEL_UNAVAILABLE";
		}
		clearTimeout(patience);
		pressing = false;
		await refresh();
		// What came of a press is in the next form. Without one, the press itself was refused.
		if (refusal && serial === pressed && !busy) {
			refused.replaceChildren(problem(`Nothing was done (${refusal}).`));
		}
	};
	const call = (command, body) => window.__TAURI_INTERNALS__.invoke(command, body);
	const closing = make("button", "plain", "Close window");
	closing.type = "button";
	closing.addEventListener("click", () => {
		forget();
		call("panel_close", { serial }).catch(refresh);
	});

	const forget = (matches = () => true) => {
		for (const field of typed.values()) {
			if (field.secret && matches(field)) field.control.value = "";
		}
	};
	let left;
	let leaving;
	const expire = () => {
		const some = [...typed.values()].some(({ control, secret }) => secret && control.value);
		forget();
		if (some) {
			refused.replaceChildren(
				problem("Nobody used this window for five minutes. The hidden fields were cleared."),
			);
		}
	};
	const leave = () => {
		if (left !== undefined) return;
		left = Date.now();
		leaving = setTimeout(expire, AWAY_MS);
	};
	const comeBack = () => {
		clearTimeout(leaving);
		// A timer stands still while the computer sleeps.
		if (left !== undefined && Date.now() - left >= AWAY_MS) expire();
		left = undefined;
	};
	const arrange = () => {
		const waits = pressing || busy;
		const off = waits || unread;
		const missing = [...ticks.values()].some(
			({ control, required }) => required && !control.checked,
		);
		for (const { control } of [...typed.values(), ...ticks.values()]) control.disabled = off;
		for (const { control, enabled, style } of buttons) {
			control.disabled = off || !enabled || (style === "main" && (blocked || missing));
		}
		// The form's own way out may not be open while it works.
		closing.hidden = !waits && buttons.some(({ action }) => /^(?:cancel|close)$/.test(action));
		const text = waits ? "Working…" : missing ? "Tick every box to go on." : "";
		if (working.textContent !== text) working.replaceChildren(text);
	};

	const labelled = (control, label, hint) => {
		controls += 1;
		control.id = `control-${controls}`;
		const caption = make("label", "", label);
		caption.htmlFor = control.id;
		const note = hint ? [small(hint)] : [];
		for (const element of note) {
			element.id = `${control.id}-hint`;
			control.setAttribute("aria-describedby", element.id);
		}
		return make("div", "field", caption, ...note, control);
	};
	const textControl = (type, max) => {
		const control = make("input");
		control.type = type;
		control.maxLength = max;
		control.autocomplete = "off";
		control.spellcheck = false;
		control.setAttribute("autocapitalize", "none");
		control.setAttribute("autocorrect", "off");
		return control;
	};
	// The field itself would drop line breaks and cut what is too long, without a word.
	const pasted = (control, max) => {
		const fault = withRole("alert", make("p", "fault"));
		control.addEventListener("input", () => fault.replaceChildren());
		control.addEventListener("paste", ({ clipboardData }) => {
			const text = clipboardData?.getData("text/plain") ?? "";
			const why = /\p{Cc}/u.test(text)
				? "It has more than one line, or a character that can't be seen."
				: text.length > max
					? "It is too long."
					: "";
			control.value = why ? "" : text;
			fault.replaceChildren(why ? `Nothing was pasted. ${why} Copy it again.` : "");
		});
		return fault;
	};
	const button = ({ action, enabled, label, style }) => {
		const control = make("button", style, label);
		control.type = "button";
		control.addEventListener("click", () => press(action));
		buttons.push({ action, control, enabled, style });
		return control;
	};
	const blocks = {
		review: ({ view }) => review(view),
		text: ({ text }) => [make("p", "", text)],
		notice: (block) => [block.tone === "info" ? notice(block) : withRole("alert", notice(block))],
		facts: ({ facts }) => [
			rows(facts.map(({ label, note, value }) => ({ label, note, value: data(value) }))),
		],
		code: ({ groups, label }) => {
			const list = make(
				"ol",
				"code exact",
				...groups.map((group) => {
					const shown = make("span", "", group);
					shown.setAttribute("aria-hidden", "true");
					return make("li", "", shown, make("span", "sr-only", [...group].join(" ")));
				}),
			);
			list.setAttribute("aria-label", label);
			return [make("p", "", label), list];
		},
		secret: ({ digits, hint, label, max, name }) => {
			const control = textControl("password", max);
			for (const way of ["copy", "cut", "dragstart", "drop", "paste"]) {
				control.addEventListener(way, (event) => event.preventDefault());
			}
			typed.set(name, { control, digits, secret: true });
			const field = labelled(control, label, hint);
			// A PIN is typed by the person in front of the window, not taken from another program.
			if (digits) {
				control.inputMode = "numeric";
				control.addEventListener("input", () => {
					const only = control.value.replace(/[^0-9]/g, "");
					if (only !== control.value) control.value = only;
				});
			} else {
				field.append(pasted(control, max));
			}
			return [field];
		},
		entry: ({ hint, label, max, name }) => {
			const control = textControl("text", max);
			typed.set(name, { control, secret: false });
			return [labelled(control, label, hint)];
		},
		check: ({ detail, label, name, on, required }) => {
			const control = make("input");
			control.type = "checkbox";
			control.checked = on;
			control.addEventListener("change", arrange);
			ticks.set(name, { control, required });
			return [
				make(
					"label",
					"tick",
					control,
					make("span", "", label, ...(detail ? [": ", data(detail)] : [])),
				),
			];
		},
	};

	const load = async (name) => {
		const response = await fetch(name, {
			cache: "no-store",
			credentials: "omit",
			redirect: "error",
		});
		if (!response.ok) throw new Error(name);
		return response.json();
	};

	// Only the inside of <main> is replaced: the isolation frame beside it has to stay.
	const show = (...children) => {
		main.replaceChildren(...children);
		main.setAttribute("aria-busy", "false");
	};

	const draw = (next, replaced) => {
		// Entries stay when the same form comes again. Secrets never do.
		const kept = new Map();
		let active;
		if (next && !replaced && next.title === form?.title) {
			for (const [name, { control, secret }] of typed) {
				if (secret) continue;
				kept.set(name, control.value);
				if (control === document.activeElement) active = name;
			}
		}
		forget();
		form = next;
		typed.clear();
		ticks.clear();
		buttons = [];
		clearTimeout(untilRead);
		unread = Boolean(replaced);
		state.replaceChildren();
		timing.replaceChildren();
		refused.replaceChildren();
		if (!next) {
			show(heading("Review"), muted("No review is open."), make("div", "actions", closing));
			main.querySelector("h1").focus();
			return;
		}
		const warning = unread
			? [problem("This took the place of what was open here before. Read it before you go on.")]
			: [];
		// A problem stands right above what has to be done about it.
		const alert = next.problem ? [problem(next.problem)] : [];
		const first = next.blocks.findIndex(({ kind }) => /^(?:secret|entry|check)$/.test(kind));
		const parts = next.blocks.map((block) => blocks[block.kind](block));
		parts.splice(first < 0 ? parts.length : first, 0, alert);
		const actions = make("div", "actions", ...next.buttons.map(button), closing);
		show(heading(next.title), ...warning, ...parts.flat(), refused, working, actions);
		if (unread) {
			arrange();
			untilRead = setTimeout(() => {
				unread = false;
				arrange();
			}, UNREAD_MS);
		}
		for (const [name, value] of kept) {
			const again = typed.get(name);
			if (again && !again.secret) again.control.value = value;
		}
		const control = main.querySelector("input");
		// A message is read from its top, before anything is typed for it. So is a form that took
		// another one's place: the digits that come now may be meant for that one.
		const reading = unread || (next.blocks.some(({ kind }) => kind === "review") && !next.problem);
		const focused = typed.get(active)?.control ?? (reading ? undefined : control);
		const target = reading ? undefined : alert[0];
		(focused ?? main.querySelector("h1")).focus({ preventScroll: Boolean(target) });
		target?.scrollIntoView({ block: "center" });
	};

	const loadForm = async () => {
		const answer = await load("review.json");
		serial = answer.serial;
		lastClock = "";
		draw(answer.state === "open" ? answer.form : undefined, answer.replaced);
	};

	const schedule = () => {
		clearTimeout(timer);
		timer = setTimeout(refresh, pressing || busy || form?.waiting ? SOON_MS : REFRESH_MS);
	};
	const refresh = async () => {
		if (asking) {
			askAgain = true;
			return;
		}
		asking = true;
		try {
			do {
				askAgain = false;
				let clock = await load("clock.json");
				while (clock.serial !== serial) {
					await loadForm();
					// What came of a press is on show now.
					pressing = false;
					clock = await load("clock.json");
				}
				({ blocked, busy } = clock);
				arrange();
				const text = JSON.stringify(clock);
				if (clock.status && text !== lastClock) {
					state.replaceChildren(notice(clock.status));
					timing.replaceChildren(rows(clock.rows), ...clock.notices.map(notice));
					lastClock = text;
				}
			} while (askAgain);
		} catch {
			if (serial !== null) {
				serial = null;
				form = undefined;
				forget();
				typed.clear();
				ticks.clear();
				buttons = [];
				show(
					heading("Review"),
					problem("This window can't read the message. Close it and open the review again."),
				);
				main.querySelector("h1").focus();
			}
		} finally {
			asking = false;
			schedule();
		}
	};

	main.addEventListener("keydown", (event) => {
		const own = [...typed.values()].some(({ control }) => control === event.target);
		if (event.key !== "Enter" || event.repeat || event.isComposing || !own) return;
		event.preventDefault();
		const chief = buttons.find(({ style }) => style === "main");
		if (chief && !chief.control.disabled) press(chief.action);
	});
	document.addEventListener("visibilitychange", () => {
		if (document.hidden) {
			forget(({ digits }) => digits);
			leave();
		} else if (document.hasFocus()) {
			comeBack();
		}
		refresh();
	});
	window.addEventListener("blur", leave);
	window.addEventListener("focus", comeBack);
	refresh();
}
