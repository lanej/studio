import { expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { createTestRenderer } from "@opentui/core/testing";
import { dashboardLink } from "../src/dashboard/links.js";
import { dashboardView } from "../src/dashboard/view.js";
import { activityRecords, records, reviewDetail } from "../src/dashboard/records.js";
import {
  ListActivityResponseSchema,
  SnapshotSchema,
  WatchDashboardResponseSchema,
} from "../src/gen/octomanager/v2/scheduler_pb.js";
import { RepairState } from "../src/gen/octomanager/v2/repairs_pb.js";
import {
  ActionState,
  DeliveryState,
  TrackingState,
} from "../src/gen/octomanager/v2/tracking_pb.js";

test("Publisher keeps its one-cell rose stamp at the bottom left through navigation and resize", async () => {
  await using terminal = await createTestRenderer({ width: 104, height: 22 });
  const view = dashboardView(terminal.renderer, {
    changed() {
      view.update([], "Live", "Reconnecting to coordinator");
    },
    action() {},
    quit() {},
  });
  await terminal.flush();
  const footer = () => terminal.captureSpans().lines.at(-1)?.spans;
  expect(footer()?.[0]?.text).toBe("\u{f0d39}");
  expect(footer()?.[0]?.width).toBe(1);
  expect(footer()?.[0]?.fg.toInts()).toEqual([216, 157, 174, 255]);
  expect(terminal.captureCharFrame().trimEnd().split("\n").at(-1)).toContain(" Publisher   q Quit");

  terminal.mockInput.pressKey("3");
  terminal.resize(64, 17);
  await terminal.flush();
  const stacked = terminal.captureCharFrame().trimEnd().split("\n");
  expect(stacked.at(-2)).toContain("q Quit");
  expect(stacked.at(-1)).toBe("\u{f0d39} Publisher   h/l Pages");
  expect(stacked.some((line) => line.includes("Reconnecting to coordinator"))).toBe(true);

  terminal.resize(18, 5);
  await terminal.flush();
  const compact = terminal.captureCharFrame().split("\n");
  expect(compact[4]?.trimEnd()).toBe("\u{f0d39} q Quit");
});

test("ASCII dashboard themes retain a readable Publisher identity", async () => {
  for (const theme of ["mono", "contrast"] as const) {
    await using terminal = await createTestRenderer({ width: 100, height: 12 });
    dashboardView(terminal.renderer, { changed() {}, action() {}, quit() {} }, theme);
    await terminal.flush();
    expect(terminal.captureCharFrame().trimEnd().split("\n").at(-1)).toStartWith(
      "Publisher   q Quit",
    );
  }
});

test("Tracking retains the selected PR and inspection when observations reorder", async () => {
  await using terminal = await createTestRenderer({
    width: 120,
    height: 17,
    kittyKeyboard: true,
  });
  const first = {
    id: "first",
    url: "https://github.com/owner/repo/pull/1",
    trackingState: TrackingState.WATCHING,
    enabled: true,
  };
  const second = {
    id: "second",
    url: "https://github.com/owner/repo/pull/2",
    trackingState: TrackingState.DRAINING,
    ownerAgentId: "expected-owner",
    enabled: true,
  };
  let snapshot = create(SnapshotSchema, { tracking: { prs: [first, second] } });
  const view = dashboardView(terminal.renderer, {
    changed() {
      update();
    },
    action() {},
    quit() {},
  });

  function update() {
    view.update(
      records(view.screen, snapshot, () => "Unknown", 24),
      "Live",
      "",
    );
  }

  update();
  terminal.mockInput.pressKey("d");
  terminal.mockInput.pressKey("4");
  await terminal.flush();
  expect(terminal.captureCharFrame()).toContain(" owner/repo #1");
  terminal.mockInput.pressKey("j");
  terminal.mockInput.pressEnter();
  await terminal.flush();
  expect(terminal.captureCharFrame()).toContain("Owner: expected-owner");

  snapshot = create(SnapshotSchema, {
    tracking: { prs: [second, first] },
    mergeStatuses: [{ prId: second.id, state: "uncertain" }],
  });
  update();
  terminal.resize(58, 17);
  await terminal.flush();
  expect(terminal.captureCharFrame()).toContain("Owner: expected-owner");
  expect(terminal.captureCharFrame()).toContain("Merge outcome unknown");
  expect(terminal.captureCharFrame()).not.toContain("owner/repo #1");

  terminal.mockInput.pressEscape();
  await terminal.waitForFrame((frame) => frame.includes(" owner/repo #2"));
  terminal.mockInput.pressEscape();
  await terminal.waitForFrame((frame) => frame.includes("PUBLISHER  / Attention"));
  expect(terminal.captureCharFrame()).toContain("Merge outcome unknown");
});

test("Attention excludes closed PRs with historical uncertain merge operations", () => {
  const snapshot = create(SnapshotSchema, {
    tracking: {
      prs: [
        {
          id: "closed",
          url: "https://github.com/owner/repo/pull/1",
          observation: { lifecycle: "closed" },
        },
        {
          id: "open",
          url: "https://github.com/owner/repo/pull/2",
          observation: { lifecycle: "open" },
        },
      ],
    },
    mergeStatuses: [
      { prId: "closed", state: "uncertain" },
      { prId: "open", state: "uncertain" },
    ],
  });
  expect(records("Attention", snapshot, () => "Unknown", 24).map((row) => row.prId)).toEqual([
    "open",
  ]);
  expect(records("Deliveries", snapshot, () => "Unknown", 24).map((row) => row.prId)).toEqual([
    "open",
    "closed",
  ]);
});

test("wide Attention keeps long subjects inside the list and shows delivery evidence beside it", async () => {
  await using terminal = await createTestRenderer({
    width: 108,
    height: 21,
    kittyKeyboard: true,
  });
  const subject = "an-intentionally-long-organization-name/a-long-repository-name";
  const snapshot = create(SnapshotSchema, {
    tracking: {
      prs: [
        {
          id: "first",
          url: `https://github.com/${subject}/pull/1`,
          enabled: true,
        },
      ],
    },
    mergeStatuses: [{ prId: "first", state: "uncertain" }],
  });
  const view = dashboardView(terminal.renderer, {
    changed() {},
    action() {},
    quit() {},
  });
  view.update(
    records("Attention", snapshot, () => "Unknown", 24),
    "Live",
    "",
  );
  await terminal.flush();
  const frame = terminal.captureCharFrame();
  expect(frame).toContain("│  │");
  expect(frame).toContain("NEXT ACTION");
  expect(frame).toMatch(/ an-intentionally-long-[\w-]+…\s*│/u);
});

test("delivery evidence retains its exact link target and distinct categorical pills", async () => {
  await using terminal = await createTestRenderer({
    width: 80,
    height: 40,
    kittyKeyboard: true,
  });
  const url = "https://github.com/owner/repo/pull/42";
  const evidence = url + "?view=changes#pullrequestreview-712";
  const snapshot = create(SnapshotSchema, {
    tracking: {
      prs: [
        {
          id: "tracked",
          url,
          enabled: true,
          ownerAgentId: "dev",
          trackingState: TrackingState.WATCHING,
          observation: {
            headSha: "fixture",
            lifecycle: "open",
            targetBase: { ref: "refs/heads/main", sha: "base" },
          },
        },
      ],
      actions: [
        {
          id: "action",
          prId: "tracked",
          ownerAgentId: "dev",
          summary: "Verify the retry budget",
          state: ActionState.OPEN,
          evidenceUrl: evidence,
        },
      ],
      deliveries: [
        {
          id: "delivery",
          actionId: "action",
          recipientAgentId: "dev",
          state: DeliveryState.UNCERTAIN,
        },
      ],
    },
  });
  const view = dashboardView(
    terminal.renderer,
    {
      changed() {
        update();
      },
      action() {},
      quit() {},
    },
    "dark",
  );

  function update() {
    view.update(
      records(view.screen, snapshot, () => "Unknown", 24),
      "Live",
      "",
    );
  }

  update();
  terminal.mockInput.pressEnter();
  await terminal.flush();
  const text = terminal.captureCharFrame();
  expect(text).toContain("Evidence: owner/repo #42 · review 712");
  expect(text).not.toContain("https://github.com/");
  expect(text).toContain("Target branch:  main");
  const spans = terminal.captureSpans().lines.flatMap((line) => line.spans);
  const color = (value: string) => spans.find((span) => span.text.trim() === value)?.fg.toInts();
  expect(color("watching")).toEqual([166, 205, 130, 255]);
  expect(color("uncertain")).toEqual([232, 200, 139, 255]);
  expect(color("Unavailable")).toEqual([163, 177, 167, 255]);
  const selected = view.selected();
  const evidenceFact = selected?.delivery?.feedback.find(
    (item) => typeof item !== "string" && item.label === "Evidence",
  );
  expect(evidenceFact).toMatchObject({
    kind: "link",
    link: { label: "owner/repo #42 · review 712", url: evidence },
  });
});

test("compact links retain external hosts and decline unsafe terminal URLs", () => {
  expect(dashboardLink("https://build.example.org/runs/812?step=3")).toEqual({
    label: "build.example.org/runs/812?step=3",
    url: "https://build.example.org/runs/812?step=3",
  });
  expect(dashboardLink("https://github.com@external.example/project")).toBeUndefined();
  expect(dashboardLink("https://github.com/owner/repo/pull/42\u001b]8;;")).toBeUndefined();
  expect(dashboardLink("file:///tmp/report")).toBeUndefined();
});

test("Reviews warns when cached evidence is for a different revision and links to the original thread", async () => {
  await using terminal = await createTestRenderer({ width: 120, height: 40 });
  const url = "https://github.com/owner/repo/pull/42";
  const evidence = url + "?view=changes#discussion_r712";
  const snapshot = create(SnapshotSchema, {
    tracking: { prs: [{ url, observation: { headSha: "current-head" } }] },
  });
  const frame = create(WatchDashboardResponseSchema, {
    refresh: { lastError: "GitHub timed out" },
    pullRequest: {
      url,
      headSha: "previous-head",
      mayHaveMoreMessages: true,
      messages: [{ url: evidence, bodyMarkdown: "[local](file:///tmp/report)" }],
    },
  });
  const time = () => "Unknown";
  const view = dashboardView(terminal.renderer, {
    changed() {
      view.update(
        records(view.screen, snapshot, time, 24).map((row) => ({
          ...row,
          markdown: reviewDetail(frame, row, time),
        })),
        "Live",
        "",
      );
    },
    action() {},
    quit() {},
  });
  terminal.mockInput.pressKey("d");
  terminal.mockInput.pressKey("1");
  await terminal.flush();

  const rendered = terminal.captureCharFrame();
  expect(rendered).toContain("Different revision.");
  expect(rendered).toContain("current-head");
  expect(rendered).toContain("previous-head");
  expect(rendered).toContain("Review history is partial.");
  expect(rendered).toContain("GitHub timed out");
  expect(rendered).toContain("Source: owner/repo #42 · thread 712");
  expect(rendered).not.toContain(evidence);
  const lines = rendered.split("\n");
  const source = lines.findIndex((line) => line.includes("Source: owner/repo"));
  expect(terminal.renderer.getLinkAt(lines[source]?.indexOf("owner/repo") ?? -1, source)).toBe(
    evidence,
  );
  const local = lines.findIndex((line) => line.includes("local"));
  expect(local).toBeGreaterThanOrEqual(0);
  expect(terminal.renderer.getLinkAt(lines[local]?.indexOf("local") ?? -1, local)).toBeNull();
});

test("Activity exposes the caller report PR and compact evidence links", async () => {
  await using terminal = await createTestRenderer({ width: 120, height: 22 });
  const url = "https://github.com/owner/repo/pull/42";
  const evidence = url + "?view=changes#discussion_r712";
  const page = create(ListActivityResponseSchema, {
    activities: [{ sequence: 1n, report: { prUrl: url, evidenceUrl: evidence } }],
  });
  const view = dashboardView(terminal.renderer, {
    changed() {
      view.update(
        activityRecords(page, [], create(SnapshotSchema), () => "Unknown"),
        "Live",
        "",
      );
    },
    action() {},
    quit() {},
  });
  terminal.mockInput.pressKey("3");
  await terminal.flush();
  const rendered = terminal.captureCharFrame();
  expect(rendered).toContain("PR: owner/repo #42");
  expect(rendered).toContain("Evidence: owner/repo #42 · thread 712");
  expect(rendered).not.toContain(evidence);
  const lines = rendered.split("\n");
  const source = lines.findIndex((line) => line.includes("Evidence: owner/repo"));
  expect(terminal.renderer.getLinkAt(lines[source]?.indexOf("owner/repo") ?? -1, source)).toBe(
    evidence,
  );
});

test("Attention keeps uncertain repairs and scopes failed repairs to the tracked target", () => {
  const snapshot = create(SnapshotSchema, {
    tracking: {
      prs: [
        {
          id: "tracked",
          url: "https://github.com/owner/repo/pull/42",
          enabled: true,
          ownerAgentId: "dev",
          trackingState: TrackingState.WATCHING,
          observation: {
            headSha: "current-head",
            lifecycle: "open",
            targetBase: { ref: "main", sha: "target" },
          },
        },
      ],
    },
    repairs: [
      {
        id: "repair",
        prId: "tracked",
        originalHead: "current-head",
        targetRef: "main",
        targetSha: "target",
        state: RepairState.FAILED,
      },
    ],
  });
  const repair = snapshot.repairs[0];
  if (repair === undefined) {
    throw new Error("Missing repair fixture");
  }

  const condition = () =>
    records("Attention", snapshot, () => "Unknown", 24)[0]?.delivery?.condition;
  expect(condition()).toBe("Repair needs attention");
  repair.targetSha = "previous-target";
  expect(condition()).not.toBe("Repair needs attention");
  repair.targetSha = "target";
  repair.targetRef = "old-branch";
  repair.state = RepairState.BLOCKED;
  expect(condition()).not.toBe("Repair needs attention");
  repair.originalHead = "old-head";
  repair.state = RepairState.UNCERTAIN;
  expect(condition()).toBe("Repair outcome unknown");
});

test("delivery distinguishes passing current checks, approval, and confirmed merge", () => {
  const head = "a".repeat(40);
  const pr = {
    id: "pr",
    url: "https://github.com/owner/repo/pull/31",
    enabled: true,
    trackingState: TrackingState.WATCHING,
  };
  const delivery = (status: string, conclusion: string, checkHead: string, state: string) => {
    const snapshot = create(SnapshotSchema, {
      tracking: {
        prs: [
          {
            ...pr,
            observation: {
              lifecycle: state === "merged" ? "merged" : "open",
              headSha: head,
              checks: {
                variant: {
                  case: "variant1",
                  value: {
                    value: {
                      items: [{ name: "CI", status, conclusion, headSha: checkHead }],
                    },
                  },
                },
              },
            },
          },
        ],
      },
      mergeStatuses: [{ prId: pr.id, state }],
    });
    return records("Deliveries", snapshot, () => "Unknown", 24)[0]?.delivery;
  };
  const awaiting = delivery("completed", "success", head, "waiting_owner");
  expect(awaiting?.verification).toContainEqual({
    kind: "pill",
    label: "Checks",
    value: "passed",
    tone: "success",
    glyph: "checksPassed",
  });
  expect(awaiting?.authority).toContainEqual({
    kind: "pill",
    label: "Coordinator progress",
    value: "waiting owner",
    tone: "warning",
    glyph: "approval",
  });
  expect(delivery("in_progress", "success", head, "waiting_owner")?.verification[1]).toMatchObject({
    value: "complete",
  });
  expect(delivery("completed", "skipped", head, "waiting_owner")?.verification[1]).toMatchObject({
    value: "complete",
  });
  expect(
    delivery("completed", "success", "b".repeat(40), "waiting_owner")?.verification[1],
  ).toMatchObject({
    value: "complete",
  });
  expect(delivery("completed", "success", head, "merged")?.authority).toContainEqual({
    kind: "pill",
    label: "Merge result",
    value: "Confirmed",
    tone: "success",
    glyph: "merged",
  });
});
