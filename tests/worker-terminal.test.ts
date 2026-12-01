import assert from "node:assert/strict";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { workerPaneTag, workerPaneTitle, workerTerminal } from "../execution/worker-terminal.ts";

const supervisorId = "12345678-abcd-4123-8123-123456789abc";

await test("opens one detached runtime dashboard without inheriting the lead pane address", async () => {
  let starts = 0;
  let tabChecks = 0;
  const baseline = {
    TERM: "xterm-256color",
    ZELLIJ: "1",
    ZELLIJ_SESSION_NAME: "lead",
    ZELLIJ_PANE_ID: "7",
    STUDIO_CONFIG: "/runtime/config.toml",
    STUDIO_STATE_DIR: "/runtime/state",
  };
  let identity = "original";
  let dashboard = false;
  let dashboardExited = false;
  let worker = false;
  const renames: [number, string][] = [];
  const target = workerTerminal(supervisorId, baseline, {
    run(executable, args, options) {
      assert.equal(executable, "/fixture/zellij");
      if (args[0] === "list-sessions") {
        assert.deepEqual(args, ["list-sessions", "--short"]);
        return Promise.resolve("user-session\nstudio-runtime-12345678\n");
      }
      starts++;
      assert.deepEqual(args, [
        "attach",
        "--create-background",
        "studio-runtime-12345678a",
        "--",
        "/usr/bin/env",
        `STUDIO_RUNTIME_OWNER=${supervisorId}`,
        "/Studio release/scripts/studio",
        "runtime",
        "status",
      ]);
      assert.deepEqual(options, {
        cwd: "/Studio release",
        env: { TERM: "xterm-256color", STUDIO_CONFIG: "/runtime/config.toml", STUDIO_STATE_DIR: "/runtime/state" },
      });
      return Promise.resolve("");
    },
    connect(session) {
      assert.equal(session, "studio-runtime-12345678a");
      return {
        identity,
        panes: () =>
          Promise.resolve([
            {
              id: 7,
              tab_id: 12,
              is_plugin: false,
              is_floating: false,
              is_selectable: true,
              is_suppressed: false,
              exited: dashboardExited,
              terminal_command: dashboard
                ? `/usr/bin/env STUDIO_RUNTIME_OWNER=${supervisorId} /path/studio runtime status`
                : "/bin/zsh",
            },
            ...(worker
              ? [
                  {
                    id: 9,
                    tab_id: 12,
                    is_plugin: false,
                    is_floating: false,
                    is_selectable: true,
                    is_suppressed: false,
                    exited: false,
                    terminal_command: `/usr/bin/env STUDIO_LAUNCH_TOKEN=${supervisorId} /path/studio`,
                  },
                ]
              : []),
          ]),
        renameTab(tab, name) {
          renames.push([tab, name]);
          return Promise.resolve();
        },
        renamePane(pane, name) {
          renames.push([pane, name]);
          return Promise.resolve();
        },
        detachedTab() {
          tabChecks++;
          return Promise.resolve(12);
        },
        launch: () => Promise.resolve(42),
      };
    },
  });
  await assert.rejects(target.target(), /is not ready/u);
  await assert.rejects(target.ensure("/fixture/zellij", "/Studio release"), /Could not confirm the dashboard/u);
  assert.deepEqual(renames, []);
  dashboard = true;
  assert.equal(await target.ensure("/fixture/zellij", "/Studio release"), "studio-runtime-12345678a");
  assert.equal(await target.ensure("/fixture/zellij", "/Studio release"), "studio-runtime-12345678a");
  assert.deepEqual(renames, [
    [12, "Studio Runtime"],
    [7, "Runtime Status"],
  ]);
  assert.equal(tabChecks, 0);
  assert.equal((await target.target()).tab, 12);
  assert.equal((await target.target()).tab, 12);
  dashboardExited = true;
  worker = true;
  assert.deepEqual((await target.target()).placement, { anchor: 9, stack: true });
  worker = false;
  assert.equal((await target.target()).placement, "tiled");
  assert.equal(tabChecks, 4);
  identity = "replacement";
  await assert.rejects(target.target(), /was replaced/u);
  assert.equal(starts, 1);
  assert.equal(baseline.ZELLIJ_SESSION_NAME, "lead");
});

await test("does not repeat or adopt a session after an unconfirmed creation", async () => {
  let starts = 0;
  const target = workerTerminal(
    supervisorId,
    {},
    {
      run(_executable, args) {
        if (args[0] === "list-sessions") return Promise.resolve("");
        starts++;
        return Promise.reject(new Error("creation acknowledgement lost"));
      },
      connect() {
        assert.fail("Unconfirmed session must not be adopted");
      },
    },
  );
  await assert.rejects(target.ensure("/fixture/zellij", "/project"), /acknowledgement lost/u);
  await assert.rejects(target.ensure("/fixture/zellij", "/project"), /creation .* is unconfirmed/iu);
  await assert.rejects(target.target(), /is not ready/u);
  assert.equal(starts, 1);
});

await test("keeps duplicate task titles distinguishable across roles and bounds terminal text", () => {
  const first = workerPaneTag(supervisorId, []);
  const second = workerPaneTag(supervisorId, [`/usr/bin/env STUDIO_WORKER_PANE_TAG=${first} /bin/sh`]);
  assert.equal(first, "12345678");
  assert.equal(second, "12345678a");
  assert.equal(workerPaneTitle("Worker", first, " \u001b[31mSame\u001b[0m\n\t task "), "Worker 12345678 · Same task");
  assert.equal(workerPaneTitle("Review", second, "Same task"), "Review 12345678a · Same task");
  assert.equal(workerPaneTitle("Worker", first, "\r\n"), "Worker 12345678 · Task");
  const wide = workerPaneTitle("Review", second, "界".repeat(40));
  assert.match(wide, /^Review 12345678a · 界+…$/u);
  assert.ok(visibleWidth(wide) <= 48, wide);
});
