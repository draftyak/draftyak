import { unified } from "@astrojs/markdown-remark";
import rehypeRaw from "rehype-raw";
import { rehypeRepositoryLinks } from "./links.ts";

/** How the site renders Markdown. The policies stay as they are written, straight quotes included. */
export const markdown: ReturnType<typeof unified> = unified({
	rehypePlugins: [rehypeRaw, rehypeRepositoryLinks],
	smartypants: false,
});
