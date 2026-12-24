// The one file that connects the hub to its optional module: importing it runs nothing of the
// module, and calling the function loads the module's code.
export const loadComposition = (): Promise<typeof import("@draftyak/hub-siwc/compose")> =>
	import("@draftyak/hub-siwc/compose");
