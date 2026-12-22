import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

// Mock the hosted SDK boundary while importing the complete TypeScript provider.
const sdk = { get: async () => { throw new Error("No sandbox fixture"); } };
globalThis.__exportTestSdk = sdk;
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@daytonaio/sdk") {
      const source =
        "const s = globalThis.__exportTestSdk;" +
        "export class Daytona { get(...a) { return s.get(...a); } }";
      return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const { DaytonaWorkspaceProvider } = await import("../lib/workspace/daytona.ts");
hooks.deregister();
delete globalThis.__exportTestSdk;

function sandboxFixture(t, failArchive = false) {
  const root = mkdtempSync(path.join(tmpdir(), "mcp-workspace-export-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = {
    "package.json": '{"name":"example"}',
    "src/server.ts": "export const answer = 42;",
    "node_modules/dependency/index.js": "module.exports = 42;",
    "dist/server.js": "console.log('server');",
    ".agent/state.json": '{"session":"active"}',
  };
  for (const [file, contents] of Object.entries(files)) {
    const target = path.join(root, "workspace", file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, contents);
  }
  let downloads = 0;
  t.mock.method(sdk, "get", async () => ({
    state: "started",
    process: {
      async executeCommand(command) {
        if (failArchive && command.includes("tar -")) {
          return { exitCode: 1, result: "fixture archive failure" };
        }
        // Map the remote home directory into the temporary local sandbox.
        // (The provider wraps commands in sh -c '...', so the path is inserted unquoted.)
        const localCommand = command.replaceAll("/home/daytona", root);
        const result = execFileSync("/bin/sh", ["-c", localCommand], {
          encoding: "utf8",
        });
        return { exitCode: 0, result };
      },
    },
    fs: {
      async downloadFile(remotePath) {
        assert.equal(remotePath, "/home/daytona/workspace.tar.gz");
        const local = path.join(root, "workspace.tar.gz");
        assert.ok(existsSync(local));
        downloads += 1;
        return readFileSync(local);
      },
    },
  }));
  return { root, files, downloadCount: () => downloads };
}

test("the export contains source files and excludes heavyweight runtime folders", async (t) => {
  const { root } = sandboxFixture(t);
  const archive = await new DaytonaWorkspaceProvider().downloadArchive("fixture");
  assert.ok(Buffer.isBuffer(archive) && archive.length > 0);
  const members = execFileSync(
    "tar",
    ["-tzf", path.join(root, "workspace.tar.gz")],
    { encoding: "utf8" },
  );
  assert.ok(members.includes("workspace/package.json\n"));
  assert.ok(members.includes("workspace/src/server.ts\n"));
  assert.doesNotMatch(members, /workspace\/(node_modules|dist|\.agent)(\/|\n)/);
});

test("downloading preserves every file in the running workspace", async (t) => {
  const { root, files } = sandboxFixture(t);
  await new DaytonaWorkspaceProvider().downloadArchive("fixture");
  for (const [file, contents] of Object.entries(files)) {
    assert.equal(
      readFileSync(path.join(root, "workspace", file), "utf8"),
      contents,
      file,
    );
  }
});

test("an archive failure preserves runtime files and downloads nothing", async (t) => {
  const { root, files, downloadCount } = sandboxFixture(t, true);
  await assert.rejects(
    new DaytonaWorkspaceProvider().downloadArchive("fixture"),
    /fixture archive failure/,
  );
  assert.equal(downloadCount(), 0);
  for (const [file, contents] of Object.entries(files)) {
    assert.equal(
      readFileSync(path.join(root, "workspace", file), "utf8"),
      contents,
      file,
    );
  }
});

test("an existing archive symlink cannot overwrite a workspace source file", async (t) => {
  const { root, files } = sandboxFixture(t);
  const source = path.join(root, "workspace", "package.json");
  symlinkSync(source, path.join(root, "workspace.tar.gz"));
  await new DaytonaWorkspaceProvider().downloadArchive("fixture");
  assert.equal(readFileSync(source, "utf8"), files["package.json"]);
});
