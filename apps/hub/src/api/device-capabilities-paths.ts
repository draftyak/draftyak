export const DEVICE_CAPABILITIES_PATH = "/api/v1/devices/{deviceId}/capabilities";
/** UTF-8 limits of the request and of the answer. */
export const DEVICE_CAPABILITIES_REQUEST_BYTES = 1024;
export const DEVICE_CAPABILITIES_MAX_BYTES = 1024;

const PATH = /^\/api\/v1\/devices\/([^/?#]{26})\/capabilities$/;

/** The id is request data; the caller still has to check it. */
export function deviceOfCapabilities(path: string): string | undefined {
	return PATH.exec(path)?.[1];
}
