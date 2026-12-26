import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { providers } from "../src/sync/index.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const PUBLISH_SH = path.join(REPO_ROOT, ".github/sync-models/publish.sh");

function run(cmd: string[], opts: { cwd?: string; env?: Record<string, string | undefined> } = {}) {
  const proc = Bun.spawnSync(cmd, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

function mustRun(cmd: string[], opts: { cwd?: string; env?: Record<string, string | undefined> } = {}) {
  const res = run(cmd, opts);
  if (res.exitCode !== 0) {
    throw new Error(`Command failed (${res.exitCode}): ${cmd.join(" ")}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
  }
  return res;
}

async function setupFixture(opts: {
  provider: string;
  name: string;
  safe: "true" | "false";
  patchFile: string;
  patchContent: string;
}) {
  const base = await mkdtemp(path.join(tmpdir(), "models-dev-publish-test-"));
  const originDir = path.join(base, "origin.git");
  const seedDir = path.join(base, "seed");
  const repoDir = path.join(base, "repo");
  const artifactDir = path.join(base, "artifact");
  const binDir = path.join(base, "bin");
  const ghLog = path.join(base, "gh.log");
  const ghPrState = path.join(base, "gh.pr");

  await Promise.all([
    mkdir(artifactDir, { recursive: true }),
    mkdir(binDir, { recursive: true }),
  ]);

  const gitEnv = {
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };

  mustRun(["git", "init", "--bare", "--initial-branch=dev", originDir]);
  mustRun(["git", "clone", `file://${originDir}`, seedDir]);
  await mkdir(path.join(seedDir, "providers/wafer.ai/models"), { recursive: true });
  await mkdir(path.join(seedDir, "providers/waferXai/models"), { recursive: true });
  await writeFile(path.join(seedDir, "providers/wafer.ai/models/existing.toml"), 'schema = 2\nname = "Old"\n');
  await writeFile(path.join(seedDir, "providers/waferXai/models/other.toml"), 'schema = 2\nname = "Other"\n');
  mustRun(["git", "add", "."], { cwd: seedDir });
  mustRun(["git", "commit", "--no-verify", "-m", "initial"], { cwd: seedDir, env: gitEnv });
  mustRun(["git", "push", "origin", "dev"], { cwd: seedDir });

  // Generate patch from seedDir
  await writeFile(path.join(seedDir, opts.patchFile), opts.patchContent);
  mustRun(["git", "add", "."], { cwd: seedDir });
  const patch = mustRun(["git", "diff", "--cached", "--binary"], { cwd: seedDir }).stdout;

  await writeFile(path.join(artifactDir, "provider"), opts.provider);
  await writeFile(path.join(artifactDir, "name"), opts.name);
  await writeFile(path.join(artifactDir, "safe"), opts.safe);
  await writeFile(path.join(artifactDir, "report.md"), "Sync report\n");
  await writeFile(path.join(artifactDir, "changes.patch"), patch);

  mustRun(["git", "clone", "--branch", "dev", `file://${originDir}`, repoDir]);

  const ghStub = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "${ghLog}"
case "$1 $2" in
  "pr list")
    if [ -f "${ghPrState}" ]; then cat "${ghPrState}"; fi
    ;;
  "pr create")
    printf '42\\n' > "${ghPrState}"
    echo "https://github.com/anomalyco/models.dev/pull/42"
    ;;
  "pr view")
    echo "true"
    ;;
  "label create"|"pr edit"|"pr merge")
    ;;
  *)
    echo "unexpected gh invocation: $*" >&2
    exit 1
    ;;
esac
`;
  const ghPath = path.join(binDir, "gh");
  await writeFile(ghPath, ghStub);
  await chmod(ghPath, 0o755);

  return {
    base,
    originDir,
    repoDir,
    artifactDir,
    binDir,
    ghLog,
    cleanup: () => rm(base, { recursive: true, force: true }),
  };
}

test("publish.sh rejects invalid provider IDs", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "models-dev-publish-invalid-"));
  try {
    const invalid = [
      "",
      ".",
      "..",
      "a..b",
      ".wafer",
      "wafer.",
      "wafer.lock",
      "wafer/ai",
      "Wafer.ai",
      "-wafer",
      "wafer-",
      "wafer ai",
      "wafer_ai",
    ];
    for (const provider of invalid) {
      await writeFile(path.join(dir, "provider"), provider);
      await writeFile(path.join(dir, "name"), "Test");
      await writeFile(path.join(dir, "safe"), "false");
      const res = run(["bash", PUBLISH_SH, dir], {
        cwd: dir,
        env: {
          GH_REPO: "anomalyco/models.dev",
          BOT_NAME: "models-dev-bot[bot]",
          BOT_EMAIL: "bot@users.noreply.github.com",
        },
      });
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain(`::error::invalid provider: ${provider}`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("publish.sh publishes dotted provider IDs like wafer.ai safely", async () => {
  const fixture = await setupFixture({
    provider: "wafer.ai",
    name: "Wafer",
    safe: "true",
    patchFile: "providers/wafer.ai/models/existing.toml",
    patchContent: 'schema = 2\nname = "Updated"\n',
  });
  try {
    const res = run(["bash", PUBLISH_SH, fixture.artifactDir], {
      cwd: fixture.repoDir,
      env: {
        PATH: `${fixture.binDir}:${process.env.PATH}`,
        GH_REPO: "anomalyco/models.dev",
        BOT_NAME: "models-dev-bot[bot]",
        BOT_EMAIL: "bot@users.noreply.github.com",
      },
    });
    expect(res.exitCode).toBe(0);
    expect(res.stderr).toBe("");

    const refs = mustRun(["git", "for-each-ref", "--format=%(refname)", "refs/heads/"], {
      cwd: fixture.originDir,
    }).stdout;
    expect(refs).toContain("refs/heads/automation/sync-models-wafer.ai");

    const ghCalls = await readFile(fixture.ghLog, "utf8");
    expect(ghCalls).toContain("label create provider:wafer.ai");
    expect(ghCalls).toContain("pr create --repo anomalyco/models.dev --base dev --head automation/sync-models-wafer.ai");
    expect(ghCalls).toContain("pr merge 42 --repo anomalyco/models.dev --auto --squash");
  } finally {
    await fixture.cleanup();
  }
});

test("publish.sh treats dots in provider IDs literally when checking changed paths", async () => {
  const fixture = await setupFixture({
    provider: "wafer.ai",
    name: "Wafer",
    safe: "true",
    patchFile: "providers/waferXai/models/other.toml",
    patchContent: 'schema = 2\nname = "Hijacked"\n',
  });
  try {
    const res = run(["bash", PUBLISH_SH, fixture.artifactDir], {
      cwd: fixture.repoDir,
      env: {
        PATH: `${fixture.binDir}:${process.env.PATH}`,
        GH_REPO: "anomalyco/models.dev",
        BOT_NAME: "models-dev-bot[bot]",
        BOT_EMAIL: "bot@users.noreply.github.com",
      },
    });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain(
      "::warning::wafer.ai sync not auto-merged: changes providers/waferXai/models/other.toml outside providers/wafer.ai/models/",
    );

    const ghCalls = await readFile(fixture.ghLog, "utf8");
    expect(ghCalls).not.toContain("--auto");
  } finally {
    await fixture.cleanup();
  }
});

test("all registered sync providers pass publish.sh provider validation and git ref format", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "models-dev-publish-registered-"));
  try {
    await writeFile(path.join(dir, "name"), "");
    await writeFile(path.join(dir, "safe"), "false");
    for (const id of Object.keys(providers)) {
      await writeFile(path.join(dir, "provider"), id);
      const res = run(["bash", PUBLISH_SH, dir], {
        cwd: dir,
        env: {
          GH_REPO: "anomalyco/models.dev",
          BOT_NAME: "models-dev-bot[bot]",
          BOT_EMAIL: "bot@users.noreply.github.com",
        },
      });
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain(`::error::invalid name for ${id}`);

      const refCheck = run(["git", "check-ref-format", "--branch", `automation/sync-models-${id}`]);
      expect(refCheck.exitCode).toBe(0);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});