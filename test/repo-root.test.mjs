import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  compositionRoot,
  defaultRoot,
  gitRoot,
  packageRoot,
} from "../repo-root.mjs";

function tempRepo(name = "@tfc/scripts") {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "tfc-repo-root-")),
  );
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name }));
  return dir;
}

test("самостоятельный клон @tfc/scripts: корень — каталог пакета, не родитель", () => {
  const dir = tempRepo();
  fs.writeFileSync(path.join(dir, "index.mjs"), "");
  assert.equal(
    packageRoot(new URL(`file://${path.join(dir, "mcp/tools.mjs")}`)),
    dir,
  );
  assert.equal(compositionRoot(dir), null);
  assert.equal(
    defaultRoot(new URL(`file://${path.join(dir, "index.mjs")}`), {
      cwd: os.tmpdir(),
    }),
    dir,
  );
});

test("композиция tfc-plans с workspaces: корень — родитель scripts/", () => {
  const parent = tempRepo("@tfc/tfc-plans");
  const scripts = path.join(parent, "scripts");
  fs.mkdirSync(scripts);
  fs.writeFileSync(
    path.join(parent, "package.json"),
    JSON.stringify({ workspaces: ["scripts"] }),
  );
  fs.writeFileSync(
    path.join(scripts, "package.json"),
    JSON.stringify({ name: "@tfc/scripts" }),
  );
  const meta = new URL(`file://${path.join(scripts, "mcp/tools.mjs")}`);
  assert.equal(packageRoot(meta), scripts);
  assert.equal(compositionRoot(scripts), parent);
  assert.equal(defaultRoot(meta), parent);
});

test("установленная зависимость: корень — git-корень cwd, явная переменная важнее", () => {
  const consumer = tempRepo("@tfc/tfc-plans");
  fs.mkdirSync(path.join(consumer, ".git"));
  const pkg = path.join(consumer, "node_modules/@tfc/scripts");
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(
    path.join(pkg, "package.json"),
    JSON.stringify({ name: "@tfc/scripts" }),
  );
  const meta = new URL(`file://${path.join(pkg, "mcp/tools.mjs")}`);
  assert.equal(gitRoot(consumer), consumer);
  assert.equal(defaultRoot(meta, { cwd: consumer }), consumer);
  assert.equal(
    defaultRoot(meta, {
      cwd: os.tmpdir(),
      env: { TFC_PACK_ROOT: "/tmp/tfc-pack" },
      envKeys: ["TFC_PACK_ROOT"],
    }),
    "/tmp/tfc-pack",
  );
});
