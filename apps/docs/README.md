# Documentation site

A [Starlight](https://starlight.astro.build/) site with the project's policies, its vendor requirements and, as they are written, its user guides. It is built and checked here and published nowhere.

From the repository root:

```sh
pnpm --filter @draftyak/docs --fail-if-no-match run typecheck
pnpm --filter @draftyak/docs --fail-if-no-match run test
pnpm --filter @draftyak/docs --fail-if-no-match run build
pnpm --filter @draftyak/launch-checks --fail-if-no-match run docs
```

`build` writes `dist/` and fails when a link, a fragment or a file that a page loads is missing. `docs` checks `dist/` again and lists the user pages that are still missing; see [the check](../../tools/launch-checks/README.md#documentation-site).

## Pages

- **Repository documents.** `src/sources.ts` lists each one with its address. `src/prepare.ts` copies them into `src/content/docs/generated/`, which Git ignores and every build clears first. Edit the document itself, never the copy. It has to start with its title, which becomes the title of the page.
- **Written pages** live in `src/content/docs/`. Links between them and to the rest of the repository are relative file paths, such as `gmail.md` or `../../../../../../PRIVACY.md` in a user guide, so they work on GitHub too.
- **User pages** that a release needs are listed in `src/required-pages.ts`. Keep an unfinished one out with `draft: true` in its front matter. The build then leaves it out and the check still calls it missing.

A link to a document or page of the site leads there. A link to any other tracked file leads to GitHub, on the branch named in `src/links.ts`. Anything else stops the build.

The site loads nothing from other servers: no fonts, scripts, images or analytics. Its search runs in the browser on an index that the build makes. Images are published as they are, so the build never needs `sharp`.
