import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { posix as path } from "node:path";
import { fileURLToPath } from "node:url";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown, gfmToMarkdown } from "mdast-util-gfm";
import { toMarkdown } from "mdast-util-to-markdown";
import { gfm } from "micromark-extension-gfm";
import { componentLeads } from "./component-leads.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const site = fileURLToPath(new URL("../", import.meta.url));
const repository = "https://github.com/lanej/studio";
const guidesDirectory = "src/content/docs/guides";
const mediaDirectory = "studio-assets";

// Route names are independent of the repository's directory layout.
const pages = new Map([
  ["README.md", "guides"],
  ["docs/architecture.md", "guides/architecture"],
  ["docs/branding.md", "guides/branding"],
  ["docs/pr-evidence.md", "guides/pr-evidence"],
  ["migration/history.md", "guides/project-history"],
  ["indie/README.md", "guides/indie"],
  ["indie/RUNTIME.md", "guides/indie/managed-work"],
  ["indie/docs/guide.md", "guides/indie/guide"],
  ["indie/docs/neovim-documents.md", "guides/indie/neovim-documents"],
  ["indie/docs/personal-memory.md", "guides/indie/personal-memory"],
  ["indie/docs/architecture.md", "guides/indie/architecture"],
  ["indie/docs/source-layout.md", "guides/indie/source-layout"],
  ["indie/docs/ui-composition.md", "guides/indie/ui-composition"],
  ["indie/docs/brand/README.md", "guides/branding/studio"],
  ["indie/docs/brand/indie.md", "guides/branding/indie"],
  ["indie/docs/brand/morris.md", "guides/branding/morris"],
  ["producer/README.md", "guides/producer"],
  ["producer/docs/brand/README.md", "guides/branding/producer"],
  ["publisher/README.md", "guides/publisher"],
  ...[
    "activity", "agent-digests", "agent-messages", "api", "architecture",
    "categorization", "cli-output", "cli", "dashboard", "diagnostics",
    "issue-flows", "issues", "local-install", "merge-chains", "native-build",
    "pi-guide", "polling-and-auto-merge", "pr-review-planning", "review-contract-cookbook", "pr-submission", "rebase-repairs",
    "receipt-merges", "repository-policy", "retirement", "security",
    "subscriptions", "tracking",
  ].map((name) => [`publisher/docs/${name}.md`, `guides/publisher/${name}`]),
  ["publisher/docs/generated/agent-message-examples.md", "guides/publisher/agent-message-examples"],
  ["publisher/docs/brand/README.md", "guides/branding/publisher"],
  ["copydesk/README.md", "guides/copydesk"],
  ["copydesk/docs/architecture.md", "guides/copydesk/architecture"],
  ["copydesk/docs/protocol.md", "guides/copydesk/protocol"],
  ["copydesk/docs/brand/README.md", "guides/branding/copydesk"],
  ["stagehand/README.md", "guides/stagehand"],
  ["stagehand/docs/brand/README.md", "guides/branding/stagehand"],
  ["one-sheet/README.md", "guides/one-sheet"],
  ["one-sheet/MIGRATION.md", "guides/one-sheet/migration"],
  ["one-sheet/examples/cobra-completions/README.md", "guides/one-sheet/examples/cobra-completions"],
  ["one-sheet/examples/httpx-connection-resets/README.md", "guides/one-sheet/examples/httpx-connection-resets"],
  ["one-sheet/examples/ky-retry/README.md", "guides/one-sheet/examples/ky-retry"],
  ["one-sheet/examples/ky-retry/walkthrough.md", "guides/one-sheet/examples/ky-retry/walkthrough"],
  ["one-sheet/examples/reference-context/README.md", "guides/one-sheet/examples/reference-context"],
  ["one-sheet/examples/service-interactions/README.md", "guides/one-sheet/examples/service-interactions"],
]);

const titleOverrides = new Map([
  ["README.md", "Studio"],
  ["producer/README.md", "Producer"],
  ["publisher/README.md", "Publisher"],
  ["copydesk/README.md", "Copydesk"],
  ["stagehand/README.md", "Stagehand"],
  ["indie/RUNTIME.md", "Managed work in Indie"],
]);

const assets = new Set();
const publicAssetPath = (source) => source.replace(/(^|\/)\.github\/review\//, "$1review-captures/");
const missingLinks = new Set();
const imageExtension = /\.(?:avif|gif|jpe?g|png|svg|webp)$/i;
const externalUrl = /^(?:[\w+.-]+:|\/\/)/;
const markdownOptions = { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] };

function pageFilename(route) {
  return route === "guides" ? "index.mdx" : `${route.slice("guides/".length)}.mdx`;
}

function relativeUrl(route, target) {
  const relative = path.relative(route, target);
  if (!relative) return ".";
  return relative === ".." || relative.startsWith("../") ? relative : `./${relative}`;
}

function resolveUrl(source, route, url) {
  if (!url || url.startsWith("#") || externalUrl.test(url)) return url;

  const [, pathname, suffix] = /^([^?#]*)(.*)$/.exec(url);
  const target = path.join(path.dirname(source), decodeURIComponent(pathname)).replace(/\/$/, "");
  const targetRoute = pages.get(target) ?? pages.get(path.join(target, "README.md"));
  if (targetRoute) return `${relativeUrl(route, targetRoute)}/${suffix}`;

  const filename = path.join(root, target);
  if (target.startsWith("../") || !existsSync(filename)) {
    missingLinks.add(`${source} links to missing repository path ${url}`);
    return url;
  }
  if (imageExtension.test(target)) {
    assets.add(target);
    return relativeUrl(route, `${mediaDirectory}/${publicAssetPath(target)}`) + suffix;
  }
  const kind = statSync(filename).isDirectory() ? "tree" : "blob";
  return `${repository}/${kind}/HEAD/${target}${suffix}`;
}

function attribute(value) {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("{", "&#123;");
}

function rewrite(node, source, route, imageDefinitions) {
  if (node.type === "html") {
    node.value = node.value
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<(\/?h1)>/gi, "")
      .replace(/\b(href|src|srcset)="([^"]+)"/g, (_, name, url) => `${name}="${attribute(resolveUrl(source, route, url))}"`)
      .replace(/<(img|source)\b([^>]*?)(?<!\/)\s*>/g, "<$1$2 />");
  }
  if (node.type === "image" || node.type === "imageReference") {
    const image = node.type === "image" ? node : imageDefinitions.get(node.identifier);
    if (image) {
      const src = attribute(resolveUrl(source, route, image.url));
      const alt = attribute(node.alt ?? "");
      const title = image.title ? ` title="${attribute(image.title)}"` : "";
      return { type: "html", value: `<img src="${src}" alt="${alt}"${title} />` };
    }
  }
  if (node.type === "link" || node.type === "definition") node.url = resolveUrl(source, route, node.url);
  if (node.children) node.children = node.children.map((child) => rewrite(child, source, route, imageDefinitions));
  return node;
}

function headingText(node) {
  if (node.value !== undefined) return node.value;
  return node.children?.map(headingText).join("") ?? "";
}

function renderComponentExample(lead, url) {
  const src = url(lead.image);
  const image = `<img src="${src}" alt="${attribute(lead.alt)}" />`;
  const picture = lead.narrowImage
    ? `<picture><source media="(max-width: 40em)" srcset="${url(lead.narrowImage)}" />${image}</picture>`
    : image;
  const focus = lead.narrowFocus ? ` data-focus="${attribute(lead.narrowFocus)}"` : "";
  return `<figure class="component-example">
    <a href="${src}"><span class="component-example-frame"${focus}>${picture}</span><span class="component-example-label">Open full-size image</span></a>
    <figcaption>${attribute(lead.caption)}</figcaption>
  </figure>`;
}

function renderComponentLead(lead, source, route) {
  const url = (value) => attribute(resolveUrl(source, route, value));
  const links = lead.links.map(([label, href]) => `<a href="${url(href)}">${attribute(label)}</a>`);
  const example = lead.image ? `\n  ${renderComponentExample(lead, url)}` : "";
  return `<div class="component-lead">
  <p>${attribute(lead.introduction)}</p>
  <div class="component-links">${links.join(" ")}</div>${example}
</div>\n\n`;
}

function render(source, route) {
  const tree = fromMarkdown(readFileSync(path.join(root, source), "utf8"), markdownOptions);
  const firstHeading = tree.children.find((node) => node.type === "heading");
  const pageHeading = firstHeading?.depth === 1 ? firstHeading : undefined;
  const title = titleOverrides.get(source) ?? (pageHeading && headingText(pageHeading));
  if (!title) throw new Error(`Add a title for ${source}`);
  const lead = componentLeads[route];
  if (lead) {
    const section = tree.children.findIndex((node) => node.type === "heading" && node.depth === 2);
    if (section < 0) throw new Error(`${source} needs a section after its introduction`);
    tree.children = tree.children.filter((node, index) => index >= section || node.type === "definition");
  } else if (pageHeading) {
    tree.children = tree.children.filter((node) => node !== pageHeading);
  }

  const definitions = new Map(tree.children.filter((node) => node.type === "definition").map((node) => [node.identifier, { ...node }]));
  rewrite(tree, source, route, definitions);
  const body = toMarkdown(tree, {
    extensions: [gfmToMarkdown({ tableCellPadding: true, tablePipeAlign: false })],
    unsafe: [{ character: "<" }, { character: "{" }, { character: "}" }],
  }).trim();
  const introduction = lead ? renderComponentLead(lead, source, route) : "";
  return `---\ntitle: ${JSON.stringify(title)}\n---\n\n${introduction}${body}\n`;
}

const documents = Array.from(pages, ([source, route]) => [pageFilename(route), render(source, route)]);
if (missingLinks.size) throw new Error(Array.from(missingLinks).join("\n"));
const staging = mkdtempSync(path.join(site, ".guide-export-"));
try {
  for (const [filename, content] of documents) {
    const destination = path.join(staging, guidesDirectory, filename);
    mkdirSync(path.dirname(destination), { recursive: true });
    writeFileSync(destination, content);
  }
  const publicMedia = path.join("public", mediaDirectory);
  for (const source of assets) {
    const destination = path.join(staging, publicMedia, publicAssetPath(source));
    mkdirSync(path.dirname(destination), { recursive: true });
    copyFileSync(path.join(root, source), destination);
  }
  for (const directory of [guidesDirectory, publicMedia]) {
    const destination = path.join(site, directory);
    mkdirSync(path.dirname(destination), { recursive: true });
    rmSync(destination, { recursive: true, force: true });
    renameSync(path.join(staging, directory), destination);
  }
} finally {
  rmSync(staging, { recursive: true, force: true });
}
console.log(`Exported ${documents.length} MDX guides and ${assets.size} media files.`);
