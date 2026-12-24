import type { AuditActorKind, AuditEvent } from "@draftyak/protocol/entities/audit";
import type { ReactElement } from "react";
import { displayTime } from "../inbox/presentation.ts";
import type { AuditPage } from "./desktop-records.ts";

export interface AuditScreenProps {
	readonly page: AuditPage;
}

const ACTORS: Readonly<Record<AuditActorKind, string>> = {
	device: "Device",
	browser: "Browser session",
	agent: "Automation",
	plugin: "Plugin",
	cli: "Command line",
	hub: "Hub",
};

function AuditRow({ event }: { readonly event: AuditEvent }): ReactElement {
	const at = displayTime(event.at);
	return (
		<tr>
			<td>
				<time dateTime={at.dateTime ?? undefined}>{at.text}</time>
			</td>
			<th scope="row">
				<code>{event.action}</code>
			</th>
			<td>
				{ACTORS[event.actor.kind]} {event.actor.id !== null && <code>{event.actor.id}</code>}
			</td>
			<td>
				<ul>
					{Object.entries(event.refs).map(([kind, id]) => (
						<li key={kind}>
							{kind} <code>{id}</code>
						</li>
					))}
				</ul>
			</td>
		</tr>
	);
}

/** Names and ids only, which is all the audit log holds. */
export function AuditScreen({ page }: AuditScreenProps): ReactElement {
	if (page.events.length === 0) return <p>No events on this page.</p>;
	return (
		<table>
			<caption>Newest first</caption>
			<thead>
				<tr>
					<th scope="col">Time</th>
					<th scope="col">Event</th>
					<th scope="col">Done by</th>
					<th scope="col">About</th>
				</tr>
			</thead>
			<tbody>
				{page.events.map((event) => (
					<AuditRow key={event.id} event={event} />
				))}
			</tbody>
		</table>
	);
}
