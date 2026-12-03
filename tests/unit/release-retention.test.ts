import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
const { cleanupServer, cleanupLocal } = require("../../ops/scripts/release-retention.cjs");

const roots: string[] = [];
function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "retention-test-")));
  roots.push(root);
  return root;
}
function dir(...parts: string[]) {
  const target = path.join(...parts);
  fs.mkdirSync(target, { recursive: true });
  return target;
}
function id(n: number) { return "echo-2026120100000" + n + "-abc12345"; }
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

it("keeps live, two rollback versions, linked dependencies and unfinished jobs", () => {
  const root = fixture();
  const [music, login, jobs, backups] = ["music", "login", "jobs", "backups"].map(n => dir(root, n));
  for (let i = 0; i < 7; i++) {
    const stamp = path.join(dir(backups, id(i)), "deployment-complete");
    fs.writeFileSync(stamp, "");
    fs.utimesSync(stamp, new Date(i * 1000), new Date(i * 1000));
    fs.writeFileSync(path.join(dir(jobs, id(i)), "result.json"), JSON.stringify({ id: id(i), status: i === 3 ? "failed" : "success" }));
    fs.writeFileSync(path.join(jobs, id(i), "release.tar.gz"), "archive");
    dir(login, id(i), ".next");
    if (i !== 5) dir(music, id(i), "node_modules");
    else fs.symlinkSync(path.join(music, id(1), "node_modules"), path.join(dir(music, id(i)), "node_modules"), "junction");
  }
  const config = { music, login, jobs, backups, current: id(6), inUse: [path.join(login, id(2))] };
  cleanupServer(config);
  for (let i = 0; i < 7; i++) {
    expect(fs.existsSync(path.join(login, id(i), ".next"))).toBe(i !== 0);
    expect(fs.existsSync(path.join(jobs, id(i), "release.tar.gz"))).toBe(i !== 0);
    expect(fs.existsSync(path.join(backups, id(i), "deployment-complete"))).toBe(true);
  }
  expect(cleanupServer(config)).toEqual([]);
});

it("cleans only verified local stages and protects junction targets and unarchived rollbacks", () => {
  const root = fixture();
  const shared = dir(root, "dependencies");
  const marker = path.join(shared, "keep");
  fs.writeFileSync(marker, "in use");
  for (let i = 0; i < 6; i++) {
    const stage = dir(root, "echo-publish-00000" + i);
    const archive = path.join(stage, id(i) + ".tar.gz");
    fs.writeFileSync(archive, "archive");
    fs.writeFileSync(path.join(stage, "receipt.json"), JSON.stringify({ schema: 2, verified: i !== 2, githubVerified: i !== 1, id: id(i), archive }));
    fs.symlinkSync(shared, path.join(dir(stage, "music"), "node_modules"), "junction");
  }
  cleanupLocal(root, id(5));
  for (let i = 0; i < 6; i++) {
    const stage = path.join(root, "echo-publish-00000" + i);
    expect(fs.existsSync(path.join(stage, id(i) + ".tar.gz"))).toBe(i !== 0);
    expect(fs.existsSync(path.join(stage, "music"))).toBe(i === 2);
  }
  expect(fs.readFileSync(marker, "utf8")).toBe("in use");
  expect(cleanupLocal(root, id(5))).toEqual([]);
  const historical = path.join(root, "echo-publish-000001", id(1) + ".tar.gz");
  expect(cleanupLocal(root, id(5), (r: { id: string }) => r.id === id(1))).toEqual([historical]);
});
