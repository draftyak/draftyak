// The one file that connects the app to its optional module: importing it runs nothing of the
// module, and calling the function loads the module's code.
export const loadComposition = (): Promise<typeof import("@draftyak/web-siwc")> =>
	import("@draftyak/web-siwc");
