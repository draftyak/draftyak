export function releaseCliEnvironment(inherited: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return Object.fromEntries(
		Object.entries(inherited).filter(([name]) => !/^NODE_(?:OPTIONS|PATH)$/i.test(name)),
	);
}
