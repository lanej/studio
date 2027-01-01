import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";

const versions = [
  {
    executable: "bd",
    repository: "gastownhall/beads",
    version: "1.3.4",
    filename: (platform: string, arch: string) => `beads_1.3.4_${platform}_${arch}.tar.gz`,
    sha256: {
      darwin_amd64: "05e713a2da8eeaba40b924184735d9a34d2da8669e4d3ac50cc716605ba10640",
      darwin_arm64: "b08a9c15bff80c42235f32946f94a6566a7d90944fe8afe45f3fd2f350596cdb",
      linux_amd64: "175c26904bde3ff9168d2282ff6b56f17b17f60c22fa5acb3dacc9fb3465303a",
      linux_arm64: "f4ee6eb3ec79bb2d7eb9d717c73efbcb6fa763cc70f726b4d055b72afdd68ad5",
    },
  },
  {
    executable: "dolt",
    repository: "dolthub/dolt",
    version: "2.7.4",
    filename: (platform: string, arch: string) => `dolt-${platform}-${arch}.tar.gz`,
    sha256: {
      darwin_amd64: "cd8db0c3d2766167b5ac0f41fd29493d9e7cb90520a90406a89351ab7e5652e4",
      darwin_arm64: "490aadba28ce1c7846b8ecff8ac21da8bf758f6f94aae96c88f7a9908ea27017",
      linux_amd64: "bfadc7c38c3883309770691445bf963be84c99ea4274f782b398be21e837c85c",
      linux_arm64: "a4a91a24d0d26641e12576796b42a0b98edf8cf6b05f2828151730723cdc5bb3",
    },
  },
] as const;

export async function verifiedFixtureBinary(
  bytes: Uint8Array<ArrayBuffer>,
  name: string,
  sha256: string,
): Promise<File> {
  const actual = Bun.CryptoHasher.hash("sha256", bytes, "hex");
  if (actual !== sha256) {
    throw new Error(`Checksum mismatch for ${name}: expected ${sha256}, received ${actual}`);
  }

  const files = await new Bun.Archive(bytes).files(`**/${name}`);
  const binaries = [...files].filter(([path]) => basename(path) === name);
  const binary = binaries[0]?.[1];
  if (binaries.length !== 1 || binary === undefined || binary.size === 0) {
    throw new Error(
      `Expected exactly one nonempty regular ${name} executable in the release archive`,
    );
  }

  return binary;
}

async function download(url: string) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(90_000) });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Download failed with HTTP ${String(response.status)}`);
      }

      return await response.bytes();
    } catch (error) {
      if (attempt === 4) {
        throw new Error(`Could not download ${url}`, { cause: error });
      }

      await Bun.sleep(500 * attempt);
    }
  }
}

async function installFixture(parent: string): Promise<string> {
  const platform = process.platform;
  const architecture = process.arch;
  if (
    (platform !== "darwin" && platform !== "linux") ||
    (architecture !== "arm64" && architecture !== "x64")
  ) {
    throw new Error(`Beads acceptance has no pinned fixture for ${platform}/${architecture}`);
  }

  const arch = architecture === "x64" ? "amd64" : architecture;
  const target = `${platform}_${arch}` as const;
  const directory = await mkdtemp(join(resolve(parent), "studio-beads-fixture-"));
  try {
    const binaries = { bd: join(directory, "bd"), dolt: join(directory, "dolt") };
    for (const release of versions) {
      const name = release.executable;
      const url = `https://github.com/${release.repository}/releases/download/v${release.version}/${release.filename(platform, arch)}`;
      const binary = await verifiedFixtureBinary(await download(url), name, release.sha256[target]);
      const executable = binaries[name];
      await Bun.write(executable, binary);
      await chmod(executable, 0o755);
      const probe = Bun.spawnSync([executable, "version"], {
        cwd: directory,
        env: { ...process.env, HOME: directory, DOLT_CLI_NO_UPDATE_CHECK: "1" },
        timeout: 10_000,
      });
      if (
        probe.exitCode !== 0 ||
        !probe.stdout.toString().startsWith(`${name} version ${release.version}`)
      ) {
        throw new Error(
          `Unexpected ${name} version result: ${probe.stdout.toString()} ${probe.stderr.toString()}`,
        );
      }
    }
    const manifest = join(directory, "runtime.json");
    await writeFile(manifest, `${JSON.stringify(binaries)}\n`);
    return manifest;
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

if (import.meta.main) {
  const [parent, ...rest] = process.argv.slice(2);
  if (parent === undefined || rest.length > 0) {
    throw new Error("Usage: bun acceptance/install-beads-fixture.ts PARENT_DIRECTORY");
  }

  console.log(await installFixture(parent));
}
