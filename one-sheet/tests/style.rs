use std::process::Command;

// Opt-in renderer boundary check; use installed shared dependencies, never download
// packages in the test. On macOS run with approval for the raw headless launch.
#[test]
#[ignore = "requires ONE_SHEET_MERMAID_BUNDLE and ONE_SHEET_PLAYWRIGHT_MODULE"]
fn representative_style_renders_in_light_and_dark_mermaid() {
    let output = Command::new(env!("CARGO_BIN_EXE_one-sheet"))
        .args(["style", "--format", "mermaid"])
        .output()
        .unwrap();
    assert!(output.status.success());
    let renderer = Command::new(std::env::var("ONE_SHEET_NODE").unwrap_or_else(|_| "node".into()))
        .args([
            "-e",
            r#"
const assert = require('node:assert/strict');
const { chromium } = require(process.env.ONE_SHEET_PLAYWRIGHT_MODULE);
const guidance = JSON.parse(process.env.ONE_SHEET_STYLE_GUIDANCE);
assert.equal(guidance.format, 'github-mermaid');
(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    for (const theme of ['default', 'dark']) {
      const page = await browser.newPage();
      try {
        await page.setContent('<main></main>');
        await page.addScriptTag({ path: process.env.ONE_SHEET_MERMAID_BUNDLE });
        await page.evaluate(async ({ theme, guidance }) => {
          mermaid.initialize({ startOnLoad: false, theme, securityLevel: 'strict' });
          const diagram = guidance.template + '\n' + guidance.edge_examples.map(e => e.snippet).join('\n');
          await mermaid.parse(diagram);
          const { svg } = await mermaid.render('acceptance', diagram);
          document.querySelector('main').innerHTML = svg;
        }, { theme, guidance });
        assert.equal(await page.locator('svg g.node').count(), 4);
        assert.equal(await page.locator('svg g.edgePaths path').count(), 3);
        const strokes = await page.evaluate(() => {
          const result = {};
          for (const name of ['added', 'removed', 'changed', 'context']) {
            const group = document.querySelector(`svg g.node.${name}`);
            const shape = group.querySelector('rect, polygon, circle, path');
            result[name] = { stroke: getComputedStyle(shape).stroke, dash: getComputedStyle(shape).strokeDasharray, text: group.textContent };
          }
          return result;
        });
        assert.equal(strokes.added.stroke, 'rgb(31, 136, 61)');
        assert.equal(strokes.removed.stroke, 'rgb(207, 34, 46)');
        assert.equal(strokes.changed.stroke, 'rgb(154, 103, 0)');
        assert.equal(strokes.context.stroke, 'rgb(110, 119, 129)');
        assert.notEqual(strokes.removed.dash, 'none');
        assert.match(strokes.removed.text, /removed/);
        const edgeColors = await page.locator('svg g.edgePaths path').evaluateAll(paths => paths.map(path => getComputedStyle(path).stroke));
        assert.equal(edgeColors[1], 'rgb(31, 136, 61)');
        assert.equal(edgeColors[2], 'rgb(207, 34, 46)');
      } finally { await page.close(); }
    }
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
"#,
        ])
        .env(
            "ONE_SHEET_STYLE_GUIDANCE",
            String::from_utf8(output.stdout).unwrap(),
        )
        .output()
        .unwrap();
    assert!(
        renderer.status.success(),
        "{}",
        String::from_utf8_lossy(&renderer.stderr)
    );
}
