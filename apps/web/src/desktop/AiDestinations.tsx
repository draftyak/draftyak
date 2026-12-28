import type { ReactElement } from "react";
import { Codes } from "./DesktopParts.tsx";

/** What the hub lets one AI provider connect to, the hub's own calls for it included. */
export interface AiProviderHosts {
	readonly id: string;
	readonly name: string;
	readonly hosts: readonly string[];
}

export interface AiDestinationsProps {
	readonly providers: readonly AiProviderHosts[];
}

/** The security screen's list of the hosts that AI drafting connects to. */
export function AiDestinations({ providers }: AiDestinationsProps): ReactElement {
	return (
		<>
			<h3>Where AI drafting connects</h3>
			{providers.length === 0 ? (
				<p>No AI provider is set up.</p>
			) : (
				<ul>
					{providers.map(({ id, name, hosts }) => (
						<li key={id}>
							<bdi>{name}</bdi>
							{hosts.length === 0 ? <p>It connects to no host.</p> : <Codes values={hosts} />}
						</li>
					))}
				</ul>
			)}
		</>
	);
}
