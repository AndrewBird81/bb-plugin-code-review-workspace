// A PR's review belongs to its repo's BB project (src/review-places.ts repoProject), a renamed repo's too: GitHub
// redirects the old name a project's remote still has, and gh says the name it has now.
import { expect, test, vi } from "vitest";

const runGh = vi.hoisted(() => vi.fn(async (args: string[]) => {
  const names: Record<string, string> = { "repos/acme/guided-review": "acme/code-review", "repos/acme/other": "acme/other" };
  const name = names[args[1]!];
  return name ? { stdout: `${name}\n`, stderr: "", code: 0 } : { stdout: "", stderr: "HTTP 404", code: 1 };
}));
vi.mock("./gh", async (orig) => ({ ...(await orig<any>()), runGh }));

import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { repoProject } from "./review-places";

const host = (projects: unknown[]) => createFakePluginHost({ pluginId: "code-review-workspace", sdk: { projects: { list: async () => projects } } as any }).bb;

test("a renamed repo's PR finds the project whose GitHub remote still has the old name; gh is asked only on a miss, once per remote", async () => {
  const bb = host([
    { id: "proj_personal", kind: "personal", gitRemoteUrl: null, sources: [] },
    { id: "proj_old", kind: "standard", gitRemoteUrl: "git@github.com:acme/guided-review.git", sources: [{ hostId: "h", path: "/src/crw", isDefault: true }] },
    { id: "proj_other", kind: "standard", gitRemoteUrl: "https://github.com/acme/other.git", sources: [] },
    { id: "proj_gitlab", kind: "standard", gitRemoteUrl: "git@gitlab.example:acme/elsewhere.git", sources: [] },
  ]);
  // A direct match asks gh nothing.
  expect((await repoProject(bb, "acme/other"))?.id).toBe("proj_other");
  expect(runGh).not.toHaveBeenCalled();
  expect((await repoProject(bb, "acme/code-review"))?.id).toBe("proj_old");
  // Only GitHub remotes are looked up.
  expect(runGh.mock.calls.map(([args]) => args[1]).sort()).toEqual(["repos/acme/guided-review", "repos/acme/other"]);
  // Kept for the process, a failure too: asked again, gh isn't.
  runGh.mockClear();
  expect((await repoProject(bb, "acme/code-review"))?.id).toBe("proj_old");
  expect(await repoProject(bb, "acme/nowhere")).toBeNull();
  expect(runGh).not.toHaveBeenCalled();
});
