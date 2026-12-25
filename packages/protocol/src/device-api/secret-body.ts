import * as z from "zod";

// A strict object that holds a secret. zod's own error names the unknown members, inherited ones
// too, and a misplaced secret can be one of the names, so this error only counts them.
export const secretBody = <Shape extends z.ZodRawShape>(
	shape: Shape,
): z.ZodPreprocess<z.ZodObject<z.core.util.Writeable<Shape>, z.core.$strict>> =>
	z.preprocess((body, context) => {
		let unknown = 0;
		if (typeof body === "object" && body !== null)
			for (const name in body) if (!Object.hasOwn(shape, name)) unknown++;
		if (unknown > 0) context.addIssue(`${unknown} unknown member(s)`);
		return body;
	}, z.strictObject(shape));
