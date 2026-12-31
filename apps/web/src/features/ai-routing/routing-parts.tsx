import {
	type Dispatch,
	type ReactElement,
	type ReactNode,
	type RefObject,
	type SetStateAction,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { ReliabilityNotice } from "../ai-reliability/ReliabilityNotice.tsx";
import type { RoutingAnswer, RoutingProvider } from "./AiRoutingScreen.tsx";

const PLACES: Readonly<Partial<Record<NonNullable<RoutingProvider["destination"]>, string>>> = {
	local: "on this computer",
	"local-network": "on your local network",
	"cloud-no-train": "on the internet",
	cloud: "on the internet",
	"cloud-consumer-plan": "on the internet",
};

export const NOT_IN_THIS_VERSION = "This isn't available in this version of DraftYak.";

export const place = ({ destination }: RoutingProvider): string =>
	destination === null
		? "somewhere the hub looks up before each draft"
		: (PLACES[destination] ?? "somewhere the hub couldn't check");

/** The provider's name, then what the hub found at its address. */
export function Whereabouts({ provider }: { readonly provider: RoutingProvider }): ReactElement {
	return (
		<>
			<bdi>{provider.name}</bdi>, {place(provider)}, at <code>{provider.endpoint}</code>
		</>
	);
}

export interface Sent<Value, Answer extends string = RoutingAnswer> {
	readonly value: Value;
	readonly status: "pending" | Answer | "unanswered";
}

export type OwnerAction<Value, Answer extends string> = readonly [
	sent: Sent<Value, Answer> | null,
	/** Resolves with the answer, or null if another action was still on its way. */
	send: (value: Value) => Promise<Answer | "unanswered" | null>,
	setSent: Dispatch<SetStateAction<Sent<Value, Answer> | null>>,
];

/** Delivers one owner action at a time and keeps the raw error off the screen. */
export function useOwnerAction<Value, Answer extends string = RoutingAnswer>(
	deliver: (value: Value) => Promise<Answer>,
): OwnerAction<Value, Answer> {
	const [sent, setSent] = useState<Sent<Value, Answer> | null>(null);
	const pending = useRef(false);
	useLayoutEffect(() => {
		pending.current = sent?.status === "pending";
	});
	const send = async (value: Value): Promise<Answer | "unanswered" | null> => {
		if (pending.current) return null;
		pending.current = true;
		const action: Sent<Value, Answer> = { value, status: "pending" };
		setSent(action);
		let status: Answer | "unanswered";
		try {
			status = await deliver(value);
		} catch {
			status = "unanswered";
		}
		// The props can show the result first; the answer no longer counts then.
		setSent((now) => (now === action ? { value, status } : now));
		return status;
	};
	return [sent, send, setSent];
}

export interface PanelProps {
	readonly opener: HTMLElement | null;
	readonly close: () => void;
}

/** Takes the focus while it is open and gives it back to the opener, or to the heir without one. */
export function Panel({
	title,
	opener,
	heir,
	version,
	close,
	children,
}: PanelProps & {
	readonly title: ReactNode;
	readonly heir?: RefObject<HTMLElement | null>;
	/** Another one means that the content started over. */
	readonly version?: number | string;
	readonly children: ReactNode;
}): ReactElement {
	const id = useId();
	const heading = useRef<HTMLHeadingElement>(null);
	useEffect(() => {
		heading.current?.focus();
		return () => {
			if (document.activeElement !== document.body) return;
			(opener?.isConnected ? opener : heir?.current)?.focus();
		};
	}, [opener, heir]);
	const shown = useRef(version);
	useEffect(() => {
		// The old content took a focus inside it along.
		if (shown.current !== version && document.activeElement === document.body)
			heading.current?.focus({ preventScroll: true });
		shown.current = version;
	}, [version]);
	return (
		<dialog
			open
			aria-labelledby={id}
			onKeyDown={(event) => {
				if (event.key === "Escape") close();
			}}
		>
			<h4 id={id} ref={heading} tabIndex={-1}>
				{title}
			</h4>
			{children}
		</dialog>
	);
}

export interface Asked {
	/** The last request for the approval window. It outlives the panel, so its answer isn't lost. */
	readonly asked: Sent<unknown> | null;
}

export function RequestState({ asked }: Asked): ReactElement {
	return (
		<>
			<p role="status">
				{asked?.status === "pending"
					? "Opening the approval window"
					: asked?.status === "done"
						? "The approval window was opened. Nothing changes until you confirm there."
						: ""}
			</p>
			{asked?.status === "refused" && (
				<p role="alert">
					The hub refused to open the approval window. This device may not have the right to ask for
					it.
				</p>
			)}
			{asked?.status === "unanswered" && (
				<p role="alert">
					DraftYak couldn't confirm that the approval window was opened. If you don't see it, try
					again.
				</p>
			)}
			{asked?.status === "changed" && (
				<p role="alert">
					Something about this provider or account has changed, so nothing was opened. Check what
					this page shows now, then try again.
				</p>
			)}
			{asked?.status === "unavailable" && <p role="alert">{NOT_IN_THIS_VERSION}</p>}
		</>
	);
}

/** The only way to a permission from this screen, always behind the reliability notice. */
export function ApprovalStep({
	asked,
	ask,
	close,
	children,
}: Asked &
	Pick<PanelProps, "close"> & {
		readonly ask: () => void;
		readonly children?: ReactNode;
	}): ReactElement {
	return (
		<form
			onSubmit={(event) => {
				event.preventDefault();
				ask();
			}}
		>
			{children}
			<ReliabilityNotice />
			<p>
				This page can't approve anything. You confirm with your PIN in the approval window, and
				nothing changes before that.
			</p>
			<button type="submit" aria-disabled={asked?.status === "pending"}>
				Continue in the approval window
			</button>
			<button type="button" onClick={close}>
				{asked === null ? "Cancel" : "Close"}
			</button>
			<RequestState asked={asked} />
		</form>
	);
}
