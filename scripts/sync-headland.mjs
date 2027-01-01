import { $ } from "bun";

const revision = "86d8c607034cd5946a8b8c28c3b04413142111cf"; // Headland v0.3.0
const [checkout, ...flags] = process.argv.slice(2);
if (!checkout || flags.length > 1 || (flags.length === 1 && flags[0] !== "--check")) {
  console.error("Usage: bun scripts/sync-headland.mjs <headland-checkout> [--check]");
  process.exit(2);
}

const tag = await $`git -C ${checkout} rev-parse refs/tags/v0.3.0^{commit}`.text();
if (tag.trim() !== revision) {
  throw new Error(`Headland v0.3.0 must point to ${revision}`);
}

const read = (name) =>
  $`git -C ${checkout} show ${revision + ":design-system/generated/native/" + name}`.text();

const pi = JSON.parse(await read("pi.json"));
const terminal = JSON.parse(await read("terminal-ui.json"));
const mermaid = await read("sage-midnight.mermaid.json");

// Preserve Indie's native coding contrast and product-specific search and attention roles.
const indieSyntax = { number: "#C4B2D9", null: "#D89DAE" };
pi.colors.syntaxNumber = indieSyntax.number;
Object.assign(pi.vars, {
  syntaxNull: indieSyntax.null,
  searchPath: "#C4B2D9",
  statusAttention: terminal.roles["status.attention"],
});

const indieTerminal = {
  ...terminal,
  roles: {
    ...terminal.roles,
    "syntax.number": indieSyntax.number,
    "syntax.null": indieSyntax.null,
  },
};

const json = (value) => JSON.stringify(value, null, 2) + "\n";
const outputs = {
  "indie/resources/sage-midnight.json": json(pi),
  "indie/resources/sage-terminal-ui.json": json(indieTerminal),
  "indie/resources/sage-midnight.mermaid.json": mermaid,
  "publisher/src/dashboard/sage-terminal-ui.json": json(terminal),
};

for (const [path, contents] of Object.entries(outputs)) {
  const file = Bun.file(new URL(`../${path}`, import.meta.url));
  if (flags[0] === "--check") {
    if (!(await file.exists()) || (await file.text()) !== contents) {
      console.error(`Headland snapshot is stale: ${path}`);
      process.exitCode = 1;
    }
  } else {
    await Bun.write(file, contents);
  }
}
