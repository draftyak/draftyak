import type { ReactElement, ReactNode } from "react";
import "./setup-screen.css";

/** The look that every screen before the application shares. */
export function SetupFrame({ children }: { readonly children: ReactNode }): ReactElement {
	return (
		<div className="setup-screen">
			<header className="setup-screen__header">
				<p className="setup-screen__brand">
					<span className="setup-screen__mark" aria-hidden="true">
						d.
					</span>
					DraftYak
				</p>
				<p className="setup-screen__caption">Your inbox. Your say.</p>
			</header>
			{children}
		</div>
	);
}
