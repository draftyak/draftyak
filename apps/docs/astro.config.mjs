import starlight from "@astrojs/starlight";
import { defineConfig, passthroughImageService } from "astro/config";
import { repositoryUrl } from "./src/links.ts";
import { markdown } from "./src/markdown.ts";
import { sources } from "./src/sources.ts";

const slugs = [...sources.values()];
const isCompliance = (slug) => slug.startsWith("compliance/");

export default defineConfig({
	image: { service: passthroughImageService() },
	markdown: { processor: markdown },
	integrations: [
		starlight({
			title: "DraftYak",
			social: [{ icon: "github", label: "GitHub", href: repositoryUrl }],
			sidebar: [
				"index",
				{ label: "Policies", items: slugs.filter((slug) => !isCompliance(slug)) },
				{ label: "Compliance", items: slugs.filter(isCompliance) },
			],
		}),
	],
});
