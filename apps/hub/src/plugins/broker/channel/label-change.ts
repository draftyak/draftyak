/** As many labels as one channel_mutate call names. */
const MAX_LABELS = 20;
/** Gmail's own bound for one batch. */
const MAX_BATCH = 1_000;
const SYSTEM_LABEL = /^(?:INBOX|UNREAD)$/;
const USER_LABEL = /^Label_[A-Za-z0-9_-]{1,122}$/;
const MESSAGE_ID = /^[A-Za-z0-9_-]{1,128}$/;

const isEmpty = (value: unknown): boolean => Array.isArray(value) && value.length === 0;
const isListOf = (item: RegExp, max: number, value: unknown): boolean =>
	Array.isArray(value) &&
	value.length > 0 &&
	value.length <= max &&
	new Set(value).size === value.length &&
	value.every((entry) => typeof entry === "string" && item.test(entry));
const isChange = (value: unknown): boolean =>
	isListOf(SYSTEM_LABEL, 1, value) || isListOf(USER_LABEL, MAX_LABELS, value);

/**
 * Whether the parsed body of an organize request is a label change that channel_mutate can ask for:
 * archived or not, read or not, or labels of the owner's own, one way at a time. To Gmail the trash
 * and the spam folder are labels too, so no other system label passes. Nor does a query, which Gmail
 * could read as part of the change.
 */
export function isGmailLabelChange(href: string, body: unknown): boolean {
	if (body === null || typeof body !== "object") return false;
	const { pathname, search } = new URL(href);
	const isBatch = pathname.endsWith("/batchModify");
	const members = ["addLabelIds", "removeLabelIds", ...(isBatch ? ["ids"] : [])];
	const {
		addLabelIds: added = [],
		removeLabelIds: removed = [],
		ids,
	} = body as Readonly<Record<string, unknown>>;
	return (
		search === "" &&
		Object.keys(body).every((name) => members.includes(name)) &&
		(!isBatch || isListOf(MESSAGE_ID, MAX_BATCH, ids)) &&
		((isEmpty(removed) && isChange(added)) || (isEmpty(added) && isChange(removed)))
	);
}
