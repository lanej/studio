# Studio collection

Read the instructions in the affected component before changing it. Keep component builds and installs independently usable. Run the affected component checks and the collection integration checks when changing a contract between components. Keep Markdown paragraphs on one source line.

Use the collection and component docs alongside the [documentation site](docs-site/README.md) when looking up Studio behavior. When a site guide is generated from repository Markdown, use the [guide inventory](docs-site/scripts/export-guides.mjs) to find its source. Edit the source Markdown and regenerate the guide.

Default to TypeScript on Bun for new application code. Keep Stagehand's standalone CLI in Go, Copydesk's Neovim client in Lua, and OneSheet's standalone CLI in Rust. Read the [collection architecture](docs/architecture.md) before proposing a new language, runtime, or cross-component dependency.

In TypeScript, brace multiline control-flow bodies and use a switch or early returns when a ternary would nest. Declare precedence explicitly where it determines an outcome.

Follow the [PR evidence workflow](docs/pr-evidence.md) when a behavioral or cross-component change benefits from a source-backed explanation. Use the [PR template](.github/pull_request_template.md) for the finished description.
