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

The six component landing pages use [website introductions and examples](scripts/component-leads.mjs) above the detailed sections from each component README. Choose a capture that shows the tool in use. Use Sage Midnight for Studio terminal captures. Link to its full size and use a narrower capture when the same example has one.

## GitHub Pages

The [Documentation workflow](../.github/workflows/documentation.yml) uploads a review artifact on pull requests. After a documentation or schema change lands on `main`, the workflow builds against the URL configured in Studio’s Pages settings, deploys the static output, and checks that the live site is serving the deployed commit and its Producer review reference. The Pages source is GitHub Actions in `lanej/studio`. The public address inherits the account domain. [Studio documentation](https://lanej.io/studio/)

Website changes from Studio branches also get a browsable preview at `https://lanej.io/studio/previews/pr-<number>/`. Open **Studio website preview** in the PR’s checks. The link appears after Pages serves the verified PR revision. Each preview has its own navigation, assets, and search, plus a `revision.txt` with its commit SHA. Pages marks preview HTML as `noindex, nofollow` and removes the snapshot when the PR closes or drops its website changes. Fork PRs have a downloadable documentation artifact.

Preview builds run with read-only permissions. A PR event requests a refresh, and the default-branch workflow compares eligible PR heads with the deployed preview inventory. It assembles the previews alongside production, so a broken draft leaves other PR previews and production available. Run **Documentation** from `main` to refresh open previews manually.

For local builds, set `STUDIO_DOCS_URL` to test a different Pages domain or project path.
