import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// Mock the hosted SDK boundary while importing the complete TypeScript provider.
const sdk = {
  create: async () => { throw new Error("No sandbox fixture"); },
  get: async () => { throw new Error("No sandbox fixture"); },
};
globalThis.__provisionTestSdk = sdk;
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@daytonaio/sdk") {
      const source =
        "const s = globalThis.__provisionTestSdk;" +
        "export class Daytona { create(...a) { return s.create(...a); } get(...a) { return s.get(...a); } }";
      return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const previousSnapshot = process.env.DAYTONA_SNAPSHOT;
delete process.env.DAYTONA_SNAPSHOT;
const { DaytonaWorkspaceProvider } = await import("../lib/workspace/daytona.ts");
if (previousSnapshot !== undefined) process.env.DAYTONA_SNAPSHOT = previousSnapshot;
hooks.deregister();
delete globalThis.__provisionTestSdk;

function fixture(t, { failAt, nonzero = false, failCleanup = false } = {}) {
  let step = 0;
  let deletes = 0;
  const failure = new Error("Provisioning step failed");
  const sandbox = {
    id: "fixture-sandbox",
    state: "started",
    process: {
      async executeCommand() {
        step += 1;
        if (step === failAt) {
          if (nonzero) return { exitCode: 1, result: "Command failed" };
          throw failure;
        }
        return { exitCode: 0, result: "" };
      },
    },
    async getPreviewLink(port) {
      assert.equal(port, 3109);
      if (failAt === "endpoint") throw failure;
      return { url: "https://fixture.example.invalid", token: "fixture-token" };
    },
    async delete() {
      deletes += 1;
      if (failCleanup) throw new Error("Cleanup unavailable");
    },
  };
  t.mock.method(sdk, "create", async () => sandbox);
  t.mock.method(globalThis, "setTimeout", (callback) => { callback(); return 0; });
  return { failure, deletes: () => deletes };
}

for (const [name, failAt] of [["clone", 1], ["install", 2], ["server start", 3], ["endpoint discovery", "endpoint"]]) {
  test(`cleans up when ${name} throws`, async (t) => {
    const state = fixture(t, { failAt });
    await assert.rejects(new DaytonaWorkspaceProvider().provision("test"), (error) => error === state.failure);
    assert.equal(state.deletes(), 1);
  });
}

test("cleans up nonzero command exits exactly once", async (t) => {
  for (const failAt of [1, 2]) {
    const state = fixture(t, { failAt, nonzero: true });
    await assert.rejects(new DaytonaWorkspaceProvider().provision("test"), /Command failed/);
    assert.equal(state.deletes(), 1);
  }
});

test("cleanup failure does not replace the original provisioning error", async (t) => {
  const state = fixture(t, { failAt: 1, failCleanup: true });
  await assert.rejects(new DaytonaWorkspaceProvider().provision("test"), (error) => error === state.failure);
  assert.equal(state.deletes(), 1);
});

test("successful provisioning keeps the sandbox running", async (t) => {
  const state = fixture(t);
  assert.deepEqual(await new DaytonaWorkspaceProvider().provision("test"), {
    workspaceId: "fixture-sandbox",
    endpoint: "https://fixture.example.invalid/mcp",
    status: "running",
    path: "/home/daytona/workspace",
  });
  assert.equal(state.deletes(), 0);
});
