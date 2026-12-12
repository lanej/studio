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

`STUDIO_DOCS_ORIGIN` can override the canonical site origin for a different GitHub Pages host. The project path stays `/studio/`.

The [Documentation workflow](../.github/workflows/documentation.yml) builds the same site for review and uploads the static output. The site is configured for [lanej.io/studio/](https://lanej.io/studio/).
