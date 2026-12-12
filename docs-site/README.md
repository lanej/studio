# Studio documentation site

The Starlight site publishes Studio's collection and component guides alongside the Connect reference for Producer, Publisher, and Copydesk. The [guide inventory](scripts/export-guides.mjs) maps repository Markdown to the site's MDX pages. Wirelit reads each component's Protobuf definitions and generates reference pages with the same navigation and search. Its revision is pinned in [`.wirelit-version`](.wirelit-version).

## Build locally

Use Node 24, npm, and Git. From this directory run:

```sh
npm ci --ignore-scripts
npm run build
npm run preview
```

Open the `/studio/` path shown by the preview server. The build validates the generated pages, project-relative links and anchors, media, canonical URLs, and the Pagefind search index. It compiles Protobuf with Buf and builds the pinned Wirelit source in temporary storage.

Use the site pages and repository docs as references. Edit the original Markdown for generated guides, or edit the owning `.proto` files for API reference changes. Run `npm run generate:guides` to refresh the MDX in `src/content/docs/guides/` and its media in `public/studio-assets/` without rebuilding the API reference. The site overview and local API guide are authored in `src/content/docs/`.

## GitHub Pages

The [Documentation workflow](../.github/workflows/documentation.yml) uploads a review artifact on pull requests. After a documentation or schema change lands on `main`, the workflow builds against the URL configured in Studio’s Pages settings, deploys the static output, and checks that the live site is serving the deployed commit and its Producer review reference. The Pages source is GitHub Actions in `lanej/studio`. The public address inherits the account domain. [Studio documentation](https://lanej.io/studio/)

For local builds, set `STUDIO_DOCS_URL` to test a different Pages domain or project path.
