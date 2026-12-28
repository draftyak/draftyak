// biome-ignore lint/suspicious/noRedundantUseStrict: The approval document loads this as a classic script.
"use strict";
{
	const REFRESH_MS = 5000;
	const main = document.querySelector("main");
	// The number of the item on show: undefined at first, null after a failure.
	let serial;
	let lastClock = "";
	let busy = false;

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
		make(
			"header",
			"",
			heading(view.title),
			make("p", "", "Fingerprint ", make("strong", "exact", view.fingerprint)),
		),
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
		main.querySelector("h1").focus();
	};

	const loadReview = async () => {
		const answer = await load("review.json");
		serial = answer.serial;
		lastClock = "";
		if (answer.state === "open") {
			state.replaceChildren();
			timing.replaceChildren();
			show(...review(answer.view));
		} else if (answer.state === "refused") {
			show(heading("This message can't be shown"), problem(answer.text), small(answer.code));
		} else {
			show(heading("Review"), muted("No review is open."));
		}
	};

	const refresh = async () => {
		if (busy) return;
		busy = true;
		try {
			let clock = await load("clock.json");
			while (clock.serial !== serial) {
				await loadReview();
				clock = await load("clock.json");
			}
			const text = JSON.stringify(clock);
			if (clock.status && text !== lastClock) {
				state.replaceChildren(notice(clock.status));
				timing.replaceChildren(rows(clock.rows), ...clock.notices.map(notice));
				lastClock = text;
			}
		} catch {
			if (serial !== null) {
				serial = null;
				show(
					heading("Review"),
					problem("This window can't read the message. Close it and open the review again."),
				);
			}
		} finally {
			busy = false;
		}
	};

	refresh();
	setInterval(refresh, REFRESH_MS);
	document.addEventListener("visibilitychange", refresh);
}
