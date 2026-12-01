import { expect, test, vi } from "vitest";
import { changedFiles } from "./patch";
import { branchAtHead, hiddenFileNotice, isSecretPath, readFeatureDiff, type FeatureDiff } from "./env-diff";
import { BASE_SHA, folderHost, type Folder } from "./env-diff.test-support";

const feature = { environmentId: "env1", machine: "MaxBook", repo: "acme/api" };
const read = (folder: Folder, include?: string[]) => readFeatureDiff(folderHost(folder).bb, feature, include);
const available = (diff: FeatureDiff) => {
  if (diff.outcome !== "available") throw new Error(`${diff.outcome}: ${diff.message}`);
  return diff;
};

test("an untracked .env stays out of the patch with its reason, and Include brings it in", async () => {
  const folder: Folder = { files: [{ path: "src/a.ts" }, { path: ".env", origin: "untracked", body: "@@ -0,0 +1 @@\n+TOKEN=hunter2\n" }] };
  const diff = available(await read(folder));
  expect(changedFiles(diff.patch)).toEqual(["src/a.ts"]);
  expect(diff.patch).not.toContain("hunter2");
  expect(diff.hidden).toEqual([{ path: ".env", reason: "secret" }]);
  // Its revision is kept, so a later edit to it still shows as a change.
  expect(Object.keys(diff.revisions)).toEqual(["src/a.ts", ".env"]);
  expect(hiddenFileNotice(diff.hidden[0]!)).toBe(".env looks like a secret, so it isn’t shown or sent to agents. Include it to review it.");

  const included = available(await read(folder, [".env"]));
  expect(changedFiles(included.patch)).toEqual(["src/a.ts", ".env"]);
  expect(included.hidden).toEqual([]);
});

test("a committed .env shows, flagged", async () => {
  const diff = available(await read({ files: [{ path: "config/.env.production", origin: "tracked" }, { path: "certs/server.pem", origin: "untracked" }] }));
  expect(changedFiles(diff.patch)).toEqual(["config/.env.production"]);
  expect(diff.flagged).toEqual(["config/.env.production"]);
  expect(diff.hidden).toEqual([{ path: "certs/server.pem", reason: "secret" }]);
});

test("secret-looking names", () => {
  for (const path of [".env", "app/.env.local", ".envrc", "server.pem", "id.KEY", "credentials.json", "aws/Credentials", ".ENV", "app\\.env.local"]) expect(isSecretPath(path), path).toBe(true);
  for (const path of ["env.ts", "src/environment.ts", "keys.ts", "docs/credential-rotation.md", "pem/readme.md"]) expect(isSecretPath(path)).toBe(false);
});

test("a binary stays out, and included, shows as GitHub shows one: no encoded contents", async () => {
  const folder: Folder = { files: [{ path: "logo.png", binary: true, origin: "untracked" }] };
  const diff = available(await read(folder));
  expect(diff.patch).toBe("");
  expect(diff.hidden).toEqual([{ path: "logo.png", reason: "binary" }]);
  const included = available(await read(folder, ["logo.png"]));
  expect(included.patch).toContain("Binary files /dev/null and b/logo.png differ");
  expect(included.patch).not.toContain("GIT binary patch");
});

test("a diff bb won't load whole, or cuts, stays out as too large; one it loads on demand is read", async () => {
  const folder: Folder = { files: [
    { path: "huge.sql", lines: 30_000, truncated: true },
    { path: "cut.json", lines: 900, truncated: true },
    { path: "big.ts", lines: 900 },
  ] };
  const diff = available(await read(folder));
  expect(changedFiles(diff.patch)).toEqual(["big.ts"]);
  expect(diff.hidden).toEqual([{ path: "huge.sql", reason: "large" }, { path: "cut.json", reason: "large" }]);
  expect(hiddenFileNotice(diff.hidden[0]!)).toBe("huge.sql’s diff is too large to show. Review it in the folder.");
  // Included, a cut diff still stays out: it would end mid-hunk.
  expect(available(await read(folder, ["huge.sql"])).hidden).toEqual([{ path: "huge.sql", reason: "large" }, { path: "cut.json", reason: "large" }]);
});

test("patches are read 50 at a time at the merge base's commit, and a cut file list says so", async () => {
  const files = Array.from({ length: 130 }, (_, i) => ({ path: `src/f${String(i).padStart(3, "0")}.ts` }));
  const { bb, calls } = folderHost({ files, listLimit: 120 });
  const diff = available(await readFeatureDiff(bb, feature));
  expect(changedFiles(diff.patch)).toEqual(files.slice(0, 120).map((f) => f.path));
  const batches = calls.filter((c) => c.method === "patches").map((c) => c.input.keys.length);
  expect(batches).toEqual([50, 50, 20]);
  for (const { input } of calls.filter((c) => c.method === "patches")) {
    for (const key of input.keys) expect(JSON.parse(key).slice(0, 3)).toEqual(["env1", { type: "all", mergeBaseBranch: BASE_SHA }, false]);
  }
  expect(diff.notice).toBe("This folder has more changed files than BB lists at once, so the review has the first 120.");
  expect(diff.mergeBaseRef).toBe(BASE_SHA);
});

test("the base: the PR's, else bb's merge base for the folder, else what it was made from, else its default branch", async () => {
  const base = async (folder: Folder, known: { repo?: string | null } = {}) => {
    const { bb, calls } = folderHost(folder);
    const diff = available(await readFeatureDiff(bb, { ...feature, ...known }));
    return [diff.base, calls.find((c) => c.method === "files")!.input.target.mergeBaseBranch];
  };
  const files = [{ path: "a.ts" }];
  // A bb worktree's merge base is where it was spawned; once the branch has a PR, GitHub's base is the one that counts.
  expect(await base({ files, env: { mergeBaseBranch: "d49cbbcf833078585cd0e4634414e52abc123aff", baseBranch: "dev" }, prBase: "staging" })).toEqual(["staging", "staging"]);
  expect(await base({ files, env: { mergeBaseBranch: "release/2", baseBranch: "dev" } })).toEqual(["release/2", "release/2"]);
  expect(await base({ files, env: { baseBranch: "dev" } })).toEqual(["dev", "dev"]);
  expect(await base({ files })).toEqual(["main", "main"]);
  // A folder with no GitHub repo has no PR to ask about.
  expect(await base({ files, env: { mergeBaseBranch: "release/2" }, prLookup: "throws" }, { repo: null })).toEqual(["release/2", "release/2"]);
  expect(await read({ files, env: { defaultBranch: null } })).toEqual({ outcome: "unavailable", message: "Couldn’t find a base branch to compare this folder with. Choose one in Diff options’ Base, then try again." });
});

test("automatic base: of bb's bases and their copies on origin, the one the branch left last", async () => {
  const base = async (folder: Folder, known: { baseRef?: string; chosenBase?: string } = {}) => available(await readFeatureDiff(folderHost(folder).bb, { ...feature, ...known })).base;
  // A local main not pulled lately: origin/main has the commits merged since, so it's 3 commits back, not 40.
  const stale: Folder = {
    files: [{ path: "a.ts" }], env: { mergeBaseBranch: "main", baseBranch: "main" },
    refs: { main: { ahead: 40 }, "origin/main": { ahead: 3 }, "origin/feat/qa": { ahead: 0 } },
  };
  expect(await base(stale)).toBe("origin/main");
  // Read again each time, not pinned to the last read's base.
  expect(await base(stale, { baseRef: "main" })).toBe("origin/main");
  // A tie: the fewest commits the base has since, then bb's own first.
  expect(await base({ ...stale, refs: { main: { ahead: 4, behind: 2 }, "origin/main": { ahead: 4 } } })).toBe("origin/main");
  expect(await base({ ...stale, refs: { main: { ahead: 4 }, "origin/main": { ahead: 4 } } })).toBe("main");
  // Never the branch's own copy on origin, and never a ref bb can't read.
  expect(await base({ ...stale, env: { ...stale.env, baseBranch: "feat/qa" } })).toBe("origin/main");
  // bb can read none of them: the last read's base stays rather than jump, else bb's own.
  expect(await base({ ...stale, refs: {} }, { baseRef: "origin/v1.7.0" })).toBe("origin/v1.7.0");
  expect(await base({ ...stale, refs: {} })).toBe("main");
  // A worktree reset to origin/v1.7.0 has it as its base once you choose it; an open PR's base wins over that.
  expect(await base({ ...stale, refs: { ...stale.refs, "origin/v1.7.0": { ahead: 9 } } }, { chosenBase: "origin/v1.7.0" })).toBe("origin/v1.7.0");
  expect(await base({ ...stale, prBase: "staging" }, { chosenBase: "origin/v1.7.0" })).toBe("staging");
  // bb can't say whether there's a PR: the base you chose stays.
  expect(await base({ ...stale, prLookup: "unavailable" }, { chosenBase: "main", baseRef: "staging" })).toBe("main");
});

test("when bb can't say whether the branch has a PR, the last read's base stays, and with none the read waits", async () => {
  const files = [{ path: "a.ts" }];
  for (const prLookup of ["unavailable", "throws"] as const) {
    const { bb } = folderHost({ files, env: { mergeBaseBranch: "main" }, prLookup });
    expect(available(await readFeatureDiff(bb, { ...feature, baseRef: "staging" })).base).toBe("staging");
    expect(await readFeatureDiff(bb, feature)).toEqual({ outcome: "unavailable", message: "Couldn’t check whether this branch has a PR, so its base isn’t known yet. Try again in a moment." });
  }
});

test("a Git plugin that answers in another shape fails the read instead of guessing", async () => {
  const files = [{ path: "a.ts" }, { path: "b.ts", lines: 900 }];
  const { bb: unrevised } = folderHost({ files, answers: { files: () => ({ outcome: "available", files: [{ path: "a.ts", previousPath: null, changeKind: "modified", binary: false, origin: "tracked", loadMode: "auto" }], truncated: false, mergeBaseRef: BASE_SHA, initialPatches: [] }) } });
  expect((await readFeatureDiff(unrevised, feature)).outcome).toBe("unavailable");
  const { bb: keyless } = folderHost({ files, answers: { patches: () => ({}) } });
  expect(await readFeatureDiff(keyless, feature)).toEqual({ outcome: "unavailable", message: "Couldn’t read the folder’s changes: BB sent no diff for b.ts." });
  for (const mergeBaseRef of ["main", "abc123", null]) {
    const { bb } = folderHost({ files, answers: { files: () => ({ outcome: "available", files: [], truncated: false, shortstat: "", mergeBaseRef, initialPatches: [] }) } });
    expect(await readFeatureDiff(bb, feature)).toEqual({ outcome: "unavailable", message: "Couldn’t find where this folder’s branch left main." });
  }
});

test("a file whose diff comes back empty was reverted since the list, so it's left out of the review whole", async () => {
  const diff = available(await read({ files: [{ path: "a.ts" }, { path: "b.ts", lines: 900, reverted: true }] }));
  expect(changedFiles(diff.patch)).toEqual(["a.ts"]);
  expect(diff.hidden).toEqual([]);
  expect(Object.keys(diff.revisions)).toEqual(["a.ts"]);
});

test("an offline machine, a removed folder, and a failed read each say what happened", async () => {
  const files = [{ path: "a.ts" }];
  const asleep = folderHost({ files, connected: false });
  expect(await readFeatureDiff(asleep.bb, feature)).toEqual({ outcome: "offline", message: "MaxBook is offline. Wake it to see the folder’s latest changes." });
  expect(asleep.calls).toEqual([]);
  // It went to sleep mid-read.
  const host = folderHost({ files, throws: "Host request timed out" });
  let connected = true;
  host.harness.inspection.sdk.stub("hosts.get", async () => ({ id: "host_max", name: "MaxBook", status: (connected = !connected) ? "disconnected" : "connected", lifecycle: { phase: "active" } }));
  expect((await readFeatureDiff(host.bb, feature)).outcome).toBe("offline");
  expect(await read({ files, throws: "boom" })).toEqual({ outcome: "unavailable", message: "Couldn’t read the folder’s changes: boom" });

  expect(await read({ files, missing: true })).toEqual({ outcome: "gone", message: "BB removed this folder, so its changes can’t be read." });
  expect((await read({ files, env: { status: "destroyed" } })).outcome).toBe("gone");
  expect(await read({ files, filesFailure: { outcome: "unavailable", failure: { code: "path_not_found", workspacePath: "/Users/me/src/api", message: "Path does not exist" } } }))
    .toEqual({ outcome: "gone", message: "The folder is no longer on its machine, so its changes can’t be read." });
  expect(await read({ files, filesFailure: { outcome: "unavailable", failure: { code: "permission_denied", workspacePath: "/Users/me/src/api", message: "Permission denied" } } }))
    .toEqual({ outcome: "unavailable", message: "Couldn’t read the folder’s changes: Permission denied" });
  expect(await read({ files, filesFailure: { outcome: "not_applicable", reason: "non_git_environment", message: "Workspace diff is not available for non-git environments" } }))
    .toEqual({ outcome: "unavailable", message: "This folder isn’t a git repository, so it has no changes to review." });
  expect(await read({ files, env: { status: "provisioning" } })).toEqual({ outcome: "unavailable", message: "The folder is still being set up. Try again in a moment." });
});

test("a base you chose that's gone, as a parent squash-merged and deleted, falls back to where the branch last left it, and says so", async () => {
  const LAST = "ab".repeat(20);
  const folder: Folder = { files: [{ path: "a.ts" }], gone: ["origin/feat/parent"], refs: { main: { ahead: 5 }, "origin/main": { ahead: 3 }, [LAST]: { ahead: 1 } } };
  const diff = available(await readFeatureDiff(folderHost(folder).bb, { ...feature, chosenBase: "origin/feat/parent", baseRef: "origin/feat/parent", mergeBaseRef: LAST }));
  // Its commits since the base are read once here, for the page's base chip, which reads no git.
  expect(diff).toMatchObject({ base: "origin/feat/parent", mergeBaseRef: LAST, baseFrom: "chosen", baseCommits: 1 });
  // It names what the diff was really against, so the base chip agrees with the notice.
  expect(diff.baseUsed).toBe(LAST);
  expect(diff.baseNotice).toMatch(/^origin\/feat\/parent is gone from the folder, merged or deleted, so the diff is against abababa/);
  // An automatic base that's gone does the same, rather than fall back to main and show the parent's commits.
  const auto = available(await readFeatureDiff(folderHost(folder).bb, { ...feature, baseRef: "origin/feat/parent", mergeBaseRef: LAST }));
  expect(auto).toMatchObject({ mergeBaseRef: LAST, baseFrom: "automatic", baseNotice: expect.stringContaining("is gone") });
  // A last commit the head no longer has: the automatic base, and the notice says the chosen one is gone.
  const moved = available(await readFeatureDiff(folderHost({ ...folder, refs: { ...folder.refs, [LAST]: { ahead: 1, behind: 2 } } }).bb, { ...feature, chosenBase: "origin/feat/parent", mergeBaseRef: LAST }));
  expect(moved).toMatchObject({ base: "origin/main", baseFrom: "automatic", baseUsed: null, baseNotice: "The base you chose, origin/feat/parent, is gone from the folder, so the diff is against the automatic base." });
  // One that's there: no notice.
  expect(available(await readFeatureDiff(folderHost(folder).bb, { ...feature, chosenBase: "main" }))).toMatchObject({ base: "main", baseFrom: "chosen", baseNotice: null });
});

test("a folder working on its default branch is against its copy on origin, so unpushed commits show", async () => {
  const folder: Folder = { files: [{ path: "a.ts" }], env: { branchName: "main" }, refs: { main: { ahead: 0 }, "origin/main": { ahead: 2 } } };
  expect(available(await readFeatureDiff(folderHost(folder).bb, { ...feature, repo: null }))).toMatchObject({ base: "origin/main", baseFrom: "automatic" });
});

test("a stacked branch is against its parent: the head of an open PR it's built on, read once for a few minutes", async () => {
  const gh = vi.fn(async (_args: string[]) => ({ code: 0, stderr: "", stdout: JSON.stringify([
    { number: 1, url: "u1", headRefName: "feat/parent", baseRefName: "main" },
    { number: 2, url: "u2", headRefName: "feat/qa", baseRefName: "feat/parent" },
    { number: 3, url: "u3", headRefName: "feat/other", baseRefName: "main" },
    { number: 4, url: "u4", headRefName: "feat/fork", baseRefName: "main", isCrossRepository: true },
  ]) }));
  const folder: Folder = {
    files: [{ path: "a.ts" }], env: { branchName: "feat/qa" },
    refs: { main: { ahead: 3 }, "origin/main": { ahead: 3 }, "origin/feat/parent": { ahead: 1 }, "origin/feat/other": { ahead: 2, behind: 4 }, "origin/feat/fork": { ahead: 1 } },
  };
  const { bb } = folderHost(folder);
  expect(available(await readFeatureDiff(bb, { ...feature, repo: "acme/stack" }, [], gh))).toMatchObject({ base: "origin/feat/parent", baseFrom: "automatic" });
  expect(gh.mock.calls[0]![0]).toEqual(expect.arrayContaining(["pr", "list", "--repo", "acme/stack", "--state", "open"]));
  await readFeatureDiff(bb, { ...feature, repo: "acme/stack" }, [], gh);
  expect(gh).toHaveBeenCalledTimes(1);
  // Without gh, or when it fails, the rest as before.
  expect(available(await readFeatureDiff(bb, { ...feature, repo: "acme/stack2" }))).toMatchObject({ base: "main" });
  const failing = vi.fn(async () => ({ code: 1, stderr: "gh: not logged in", stdout: "" }));
  expect(available(await readFeatureDiff(bb, { ...feature, repo: "acme/stack3" }, [], failing))).toMatchObject({ base: "main" });
});

test("the branch at a detached HEAD: the review's own tried first, the rest stopping at the first, kept per head; a list BB cut short says so", async () => {
  const folder: Folder = { files: [{ path: "a.ts" }], env: { branchName: null }, head: "c1".repeat(20), refs: { "feat/own": { ahead: 0 }, main: { ahead: 2 }, "feat/a": { ahead: 0 }, "feat/b": { ahead: 0 } } };
  folder.answers = { branches: () => ({ branches: ["main", "feat/a", "feat/b"], branchesTruncated: false, selectedBranch: null }) };
  const host = folderHost(folder);
  const env = { id: "env-at-head-1", defaultBranch: "main" };
  expect(await branchAtHead(host.bb, env, "feat/own")).toEqual({ branch: "feat/own", truncated: false });
  // Its own first: no list read.
  expect(host.calls.filter((call) => call.method === "branches")).toEqual([]);
  // Another folder: the first branch at HEAD, the default branch last, and the list read once.
  const other = { id: "env-at-head-2", defaultBranch: "main" };
  expect(await branchAtHead(host.bb, other)).toEqual({ branch: "feat/a", truncated: false });
  expect(host.calls.filter((call) => call.method === "branches")).toHaveLength(1);
  // Kept for this head: checked with one read, the list not read again.
  const before = host.calls.length;
  expect(await branchAtHead(host.bb, other)).toEqual({ branch: "feat/a", truncated: false });
  expect(host.calls.slice(before).map((call) => call.input.mergeBaseBranch ?? null)).toEqual([null, "feat/a"]);
  // None found among only some branches: it says so.
  folder.answers = { branches: () => ({ branches: ["main"], branchesTruncated: true, selectedBranch: null }) };
  expect(await branchAtHead(host.bb, { id: "env-at-head-3", defaultBranch: "main" })).toEqual({ branch: null, truncated: true });
});

test("a stacked parent's counts follow the head: rebased off it, the next read is against main; gh failing is asked again only after a minute", async () => {
  const gh = vi.fn(async (_args: string[]) => ({ code: 0, stderr: "", stdout: JSON.stringify([{ number: 1, url: "u1", headRefName: "feat/parent", baseRefName: "main" }]) }));
  const folder: Folder = { files: [{ path: "a.ts" }], env: { branchName: "feat/qa" }, head: "d1".repeat(20), refs: { main: { ahead: 3 }, "origin/feat/parent": { ahead: 1 } } };
  const { bb } = folderHost(folder);
  const repo = "acme/restack";
  expect(available(await readFeatureDiff(bb, { ...feature, environmentId: "env-restack", repo }, [], gh))).toMatchObject({ base: "origin/feat/parent" });
  // Rebased onto main: a new head, and the parent's no longer under it.
  Object.assign(folder, { head: "d2".repeat(20), refs: { main: { ahead: 1 }, "origin/feat/parent": { ahead: 1, behind: 3 } } });
  expect(available(await readFeatureDiff(bb, { ...feature, environmentId: "env-restack", repo }, [], gh))).toMatchObject({ base: "main" });
  // The PR list itself was read once.
  expect(gh).toHaveBeenCalledTimes(1);
  const failing = vi.fn(async () => ({ code: 1, stderr: "gh: not logged in", stdout: "" }));
  await readFeatureDiff(bb, { ...feature, repo: "acme/failing" }, [], failing);
  await readFeatureDiff(bb, { ...feature, repo: "acme/failing" }, [], failing);
  expect(failing).toHaveBeenCalledTimes(1);
});

test("a copy of the folder's own branch on GitHub, under another name, is never its stacked parent", async () => {
  const gh = vi.fn(async (_args: string[]) => ({ code: 0, stderr: "", stdout: JSON.stringify([{ number: 1, url: "u1", headRefName: "feat/nice", baseRefName: "main" }]) }));
  const folder: Folder = { files: [{ path: "a.ts" }], env: { branchName: "feat/qa" }, refs: { main: { ahead: 3 }, "origin/feat/nice": { ahead: 1 } } };
  const read = available(await readFeatureDiff(folderHost(folder).bb, { ...feature, repo: "acme/own-copy", branch: "feat/qa", remoteBranch: "feat/nice" }, [], gh));
  expect(read.base).toBe("main");
});

test("a detached folder whose PR gh can't read keeps its stored base, as a branch's does", async () => {
  const failing = vi.fn(async () => ({ code: 1, stderr: "gh: HTTP 502", stdout: "" }));
  const folder: Folder = { files: [{ path: "a.ts" }], env: { branchName: null }, refs: { "feat/jj": { ahead: 0 }, main: { ahead: 3 }, staging: { ahead: 1 } } };
  folder.answers = { branches: () => ({ branches: ["main", "feat/jj"], selectedBranch: null }) };
  const read = available(await readFeatureDiff(folderHost(folder).bb, { ...feature, repo: "acme/jj-502", branch: "feat/jj", detached: true, baseRef: "staging" }, [], failing));
  expect(read).toMatchObject({ base: "staging", baseFrom: "automatic" });
});
