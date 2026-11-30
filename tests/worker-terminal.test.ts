import assert from "node:assert/strict";
import { test } from "node:test";
import { workerTerminal } from "../execution/worker-terminal.ts";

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
  const target = workerTerminal("studio-runtime-fixture", baseline, {
    run(executable, args, options) {
      starts++;
      assert.equal(executable, "/fixture/zellij");
      assert.deepEqual(args, [
        "attach",
        "--create-background",
        "studio-runtime-fixture",
        "--",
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
      assert.equal(session, "studio-runtime-fixture");
      return {
        identity,
        detachedTab() {
          tabChecks++;
          return Promise.resolve(12);
        },
        launch: () => Promise.resolve(42),
      };
    },
  });
  await assert.rejects(target.target(), /is not ready/u);
  await target.ensure("/fixture/zellij", "/Studio release");
  await target.ensure("/fixture/zellij", "/Studio release");
  assert.equal(tabChecks, 0);
  assert.equal((await target.target()).tab, 12);
  assert.equal((await target.target()).tab, 12);
  assert.equal(tabChecks, 2);
  identity = "replacement";
  await assert.rejects(target.target(), /was replaced/u);
  assert.equal(starts, 1);
  assert.equal(baseline.ZELLIJ_SESSION_NAME, "lead");
});

await test("does not repeat or adopt a session after an unconfirmed creation", async () => {
  let starts = 0;
  const target = workerTerminal(
    "studio-runtime-fixture",
    {},
    {
      run() {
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
