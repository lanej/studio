import assert from "node:assert/strict";
import { test } from "bun:test";
import { verifiedFixtureBinary } from "../acceptance/install-beads-fixture.ts";

test("the pinned archive digest is checked before looking up an executable", async () => {
  const bytes = await new Bun.Archive(
    { "dolt-darwin-arm64/bin/dolt": "fixture executable" },
    { compress: "gzip" },
  ).bytes();
  const digest = Bun.CryptoHasher.hash("sha256", bytes, "hex");
  assert.equal(
    await (await verifiedFixtureBinary(bytes, "dolt", digest)).text(),
    "fixture executable",
  );
  const untrustedBytes = new TextEncoder().encode("not a tar archive and never executable");
  await assert.rejects(
    verifiedFixtureBinary(untrustedBytes, "dolt", digest),
    /Checksum mismatch for dolt/u,
  );
  await assert.rejects(
    verifiedFixtureBinary(bytes, "bd", digest),
    /Expected exactly one nonempty regular bd/u,
  );
});
