// Smoke test for the WorkspaceProvider added in v0.1.7. Mirrors
// provider-smoke.test.ts: shim the `vscode` module, feed a fake client,
// verify the tree renders projects + their scripts.

import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { SsgClient } from "../src/ssgClient";
import type { WorkspaceProject } from "../src/types";

import { vscodeShim } from "./_vscode-shim";

mock.module("vscode", () => vscodeShim);
const { WorkspaceProvider, ProjectItem, ScriptItem } = await import(
  "../src/providers/workspaceProvider"
);

class FakeClient {
  projects: WorkspaceProject[] = [];
  getWorkspaceProjects(): Promise<WorkspaceProject[]> {
    return Promise.resolve(this.projects);
  }
}

function asClient(f: FakeClient): SsgClient {
  return f as unknown as SsgClient;
}

async function flush(p: { refresh(): void }): Promise<void> {
  p.refresh();
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

describe("WorkspaceProvider smoke", () => {
  let client: FakeClient;
  let provider: InstanceType<typeof WorkspaceProvider>;

  beforeEach(() => {
    client = new FakeClient();
    provider = new WorkspaceProvider(asClient(client));
  });

  test("renders one ProjectItem per project at the top level", async () => {
    client.projects = [
      {
        name: "sigmashake-gov",
        path: "/repo/sigmashake-gov",
        type: "bun",
        description: "Governance engine",
        scripts: { test: "bun test", build: "bun build" },
      },
      { name: "sigmashake-web", path: "/repo/sigmashake-web", type: "cf-worker" },
    ];
    await flush(provider);
    const top = provider.getChildren();
    expect(top).toHaveLength(2);
    expect(top[0]).toBeInstanceOf(ProjectItem);
    expect((top[0] as InstanceType<typeof ProjectItem>).project.name).toBe("sigmashake-gov");
  });

  test("expanding a project yields its scripts as ScriptItem children", async () => {
    client.projects = [
      {
        name: "sigmashake-gov",
        path: "/repo/sigmashake-gov",
        type: "bun",
        scripts: { test: "bun test", build: "bun build", dev: "bun dev" },
      },
    ];
    await flush(provider);
    const top = provider.getChildren();
    const scripts = provider.getChildren(top[0]);
    expect(scripts).toHaveLength(3);
    expect(scripts.every((s) => s instanceof ScriptItem)).toBe(true);
    expect(scripts.map((s) => (s as InstanceType<typeof ScriptItem>).scriptName).sort()).toEqual([
      "build",
      "dev",
      "test",
    ]);
  });

  test("project with no scripts yields no children", async () => {
    client.projects = [{ name: "static", path: "/static", type: "native" }];
    await flush(provider);
    const top = provider.getChildren();
    expect(provider.getChildren(top[0])).toEqual([]);
  });

  test("regression: client returns non-array → getChildren() returns []", async () => {
    (client as unknown as { projects: unknown }).projects = null;
    await flush(provider);
    expect(() => provider.getChildren()).not.toThrow();
    expect(provider.getChildren()).toEqual([]);
  });
});
