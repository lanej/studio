import assert from "node:assert/strict";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { WorkspaceHost } from "../../indie/lead/extensions/workspace.ts";

// Loaded only by demo.ts. Exercise the real tree event and a retained provider handle.
export default function fixture(pi: ExtensionAPI) {
  let host: WorkspaceHost | undefined;
  let original: string | null = null;
  pi.events.on("indie:workspace", (value) => {
    host = value as WorkspaceHost;
  });
  pi.registerCommand("fixture-branch", {
    description: "Visit a fresh branch or return to the saved tip",
    async handler(args, ctx) {
      const previous = host;
      assert(previous);
      const revision = previous.revision();
      let target = original;
      if (args !== "return") {
        pi.appendEntry("parcel:fixture", { name: "base" });
        target = ctx.sessionManager.getLeafId();
        pi.appendEntry("parcel:fixture", { name: "original" });
        original = ctx.sessionManager.getLeafId();
      }
      assert(target);
      const navigation = await ctx.navigateTree(target, { summarize: false });
      assert(!navigation.cancelled);
      assert.throws(
        () => previous.update("late", new Map(), revision),
        /branch changed/,
      );
      assert.throws(() => previous.toggle(), /branch changed/);
      assert.notEqual(host, previous);
      ctx.ui.notify("Visited " + args, "info");
    },
  });
}
