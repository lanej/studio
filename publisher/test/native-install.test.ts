import { test, expect } from "bun:test";
import { serviceDefinition, startService } from "../src/install/service.js";
import { serviceCommand } from "../src/install/config.js";
import { packageRoot, workerModule } from "../src/package-root.js";
import {
  buildNative,
  validNativeCompiler,
  compilerRevision,
  compilerSource,
} from "../scripts/build-native.js";
import { join, resolve } from "node:path";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { publisherConfig, publisherState } from "../src/paths.js";

test("native installation selects the executable for both service managers and manual startup", async () => {
  const input = {
    home: "/fixture/home",
    release: "/fixture/release",
    state: "/fixture/state",
    path: "/usr/bin:/bin",
    configHome: "/fixture/config",
    codexHome: "/fixture/codex",
    executable: "/fixture/release/build/publisher",
  };
  expect(serviceCommand(input)).toEqual([input.executable]);
  const linux = serviceDefinition("linux", input, 501);
  expect(linux.target).toBe("publisher.service");
  expect(linux.text).toContain('ExecStart="/fixture/release/build/publisher" "serve"');
  const mac = serviceDefinition("darwin", input, 501);
  expect(mac.target).toBe("gui/501/com.lanej.publisher");
  expect(mac.text).toContain(
    "<key>ProgramArguments</key><array><string>/fixture/release/build/publisher</string><string>serve</string></array>",
  );
  const manual = await startService(
    linux,
    input,
    true,
    () => {
      throw new Error("No service operation expected");
    },
    false,
    "a".repeat(64),
  );
  expect(manual.manualCommand).toContain("'/fixture/release/build/publisher' 'serve'");
});

test("fresh state uses Publisher paths while existing installations retain their data", async () => {
  const home = await mkdtemp("/tmp/publisher-paths-");
  try {
    const candidate = join(home, ".local/state/publisher");
    const legacy = join(home, ".local/state/octo-manager");
    const configHome = join(home, ".config");
    expect(publisherState(undefined, {}, home)).toBe(candidate);
    expect(publisherConfig(configHome)).toBe(join(configHome, "publisher/config.json"));
    await mkdir(legacy, { recursive: true });
    await mkdir(join(configHome, "octo-manager"), { recursive: true });
    await writeFile(join(configHome, "octo-manager/config.json"), "{}");
    expect(publisherState(undefined, {}, home)).toBe(legacy);
    expect(publisherConfig(configHome)).toBe(join(configHome, "octo-manager/config.json"));
    expect(
      publisherState(
        undefined,
        { OCTO_MANAGER_STATE: "/legacy", PUBLISHER_STATE: "/canonical" },
        home,
      ),
    ).toBe("/canonical");
    expect(publisherState("/explicit", { PUBLISHER_STATE: "/canonical" }, home)).toBe("/explicit");
    await mkdir(candidate);
    expect(() => publisherState(undefined, {}, home)).toThrow("both state directories");
    expect(publisherState(undefined, { PUBLISHER_STATE: legacy }, home)).toBe(legacy);
    await rm(candidate, { recursive: true });
    await symlink(legacy, candidate);
    expect(publisherState(undefined, {}, home)).toBe(await realpath(legacy));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("source development retains module-relative roots and ordinary worker paths", () => {
  expect(packageRoot()).toBe(resolve(import.meta.dir, ".."));
  expect(workerModule("job", new URL("./fake-worker.mjs", import.meta.url).href)).toBe(
    resolve(import.meta.dir, "fake-worker.mjs"),
  );
});

test("stable Bun cannot masquerade as the selected native compiler by accepting --aot", () => {
  expect(() => buildNative(process.execPath, "/unused/native-output")).toThrow(
    "Select the verified native AOT compiler",
  );
});

test("native release reuse requires the selected compiler provenance", () => {
  const metadata = {
    revision: compilerRevision,
    source: compilerSource,
    sha256: "a".repeat(64),
  };
  expect(validNativeCompiler(metadata)).toBe(true);
  for (const invalid of [
    undefined,
    {},
    { ...metadata, revision: "1.4.5" },
    { ...metadata, source: "unknown" },
    { ...metadata, sha256: "unknown" },
  ]) {
    expect(validNativeCompiler(invalid)).toBe(false);
  }
});
