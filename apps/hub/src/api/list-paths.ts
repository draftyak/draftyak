export const DEVICES_PATH = "/api/v1/devices";
export const PLUGINS_PATH = "/api/v1/plugins";
export const AUDIT_PATH = "/api/v1/audit";
export const MAILBOXES_PATH = "/api/v1/mailboxes";
/** UTF-8 response limits. The largest possible page of each list fits. */
export const DEVICE_PAGE_MAX_BYTES = 65_536;
export const PLUGIN_LIST_MAX_BYTES = 65_536;
export const AUDIT_PAGE_MAX_BYTES = 262_144;
export const MAILBOX_PAGE_MAX_BYTES = 16_384;

/** The limit of the list at a path, whose query its handler still has to check. */
export function listMaxBytes(path: string): number | undefined {
	const [list] = path.split("?", 1);
	if (list === DEVICES_PATH) return DEVICE_PAGE_MAX_BYTES;
	if (list === PLUGINS_PATH) return PLUGIN_LIST_MAX_BYTES;
	if (list === MAILBOXES_PATH) return MAILBOX_PAGE_MAX_BYTES;
	return list === AUDIT_PATH ? AUDIT_PAGE_MAX_BYTES : undefined;
}
