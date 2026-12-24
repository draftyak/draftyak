export interface ScreenTracker {
	/** Follows an element until the returned function is called. */
	readonly watch: (id: string, element: Element) => () => void;
}

/** Reports which of the watched elements can be seen. Without browser support all of them count. */
export function createScreenTracker(report: (ids: readonly string[]) => void): ScreenTracker {
	const ids = new Map<Element, string>();
	const visible = new Set<string>();
	const observer =
		typeof IntersectionObserver === "undefined"
			? undefined
			: new IntersectionObserver((entries) => {
					for (const { target, isIntersecting } of entries) {
						const id = ids.get(target);
						if (id === undefined) continue;
						if (isIntersecting) visible.add(id);
						else visible.delete(id);
					}
					report([...visible]);
				});
	return Object.freeze({
		watch(id: string, element: Element): () => void {
			ids.set(element, id);
			if (observer === undefined) {
				visible.add(id);
				report([...visible]);
			} else observer.observe(element);
			return () => {
				observer?.unobserve(element);
				ids.delete(element);
				if (visible.delete(id)) report([...visible]);
			};
		},
	});
}
