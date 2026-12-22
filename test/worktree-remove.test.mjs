import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { TOOLS } from "../mcp-dev/tools.mjs";

test("cleanup сохраняет чужую prunable запись и отказывает опасным целям", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "cleanup-1077-"));
  const root = path.join(base, "repo");
  fs.mkdirSync(root);
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const old = process.env.TFC_PLANS_REPO;
  const cwd = process.cwd();
  try {
    git("init", "-b", "main");
    git("config", "user.email", "fixture@example.invalid");
    git("config", "user.name", "Fixture");
    git("commit", "--allow-empty", "-m", "fixture");
    const foreign = path.join(base, "foreign");
    git("worktree", "add", "-b", "fix/foreign", foreign);
    fs.rmSync(foreign, { recursive: true });
    const target = path.join(base, "target");
    git("worktree", "add", "-b", "fix/target", target);
    process.env.TFC_PLANS_REPO = root;
    const remove = TOOLS.find((t) => t.name === "worktree_remove").handler;
    const registration = git("worktree", "list", "--porcelain");
    fs.writeFileSync(path.join(target, "dirty"), "fixture");
    assert.throws(() => remove({ worktree: "target" }));
    fs.unlinkSync(path.join(target, "dirty"));
    process.chdir(target);
    assert.throws(() => remove({ worktree: "target" }), /Сессия работает/);
    process.chdir(cwd);
    const unknown = path.join(root, ".claude/worktrees/unknown");
    fs.mkdirSync(unknown, { recursive: true });
    assert.throws(
      () => remove({ worktree: "unknown" }),
      /не найден|не является/,
    );
    assert.throws(
      () => remove({ worktree: "unknown", worktreePath: unknown }),
      /не является/,
    );
    assert.match(
      remove({ worktree: "target", worktreePath: target }),
      /удалён/,
    );
    assert.equal(fs.existsSync(target), false);
    assert.ok(registration.includes(foreign));
    assert.ok(git("worktree", "list", "--porcelain").includes(foreign));
  } finally {
    process.chdir(cwd);
    if (old === undefined) delete process.env.TFC_PLANS_REPO;
    else process.env.TFC_PLANS_REPO = old;
    fs.rmSync(base, { recursive: true, force: true });
  }
});
