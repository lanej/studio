# Studio documentation site

The Starlight site publishes a guide index and the Connect reference for Producer, Publisher, and Copydesk. Wirelit reads each component's checked-in Protobuf definitions and generates MDX with the same navigation and search as the guides. Its full revision is pinned in [`.wirelit-version`](.wirelit-version).

## Build locally

Use Node 24, npm, and Git. From this directory run:

```sh
npm ci --ignore-scripts
npm run build
npm run preview
```

Open the `/studio/` path shown by the preview server. The build validates the generated pages, project-relative links and anchors, canonical URLs, and the Pagefind search index. It compiles Protobuf with Buf and builds the pinned Wirelit source in temporary storage. The API references and `dist/` are generated. Edit the owning `.proto` files to change API documentation and edit the guides in `src/content/docs/`.

## GitHub Pages

The [Documentation workflow](../.github/workflows/documentation.yml) uploads a review artifact on pull requests. After a documentation or schema change lands on `main`, the workflow builds against the URL configured in Studio’s Pages settings, deploys the static output, and checks that the live site is serving the deployed commit and its Producer review reference. The Pages source is GitHub Actions in `lanej/studio`. The public address inherits the account domain. [Studio documentation](https://lanej.io/studio/)

For local builds, set `STUDIO_DOCS_URL` to test a different Pages domain or project path.
