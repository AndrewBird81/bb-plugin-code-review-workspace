// A review's implementation thread (src/thread-command.ts): bb review thread shows, sets, starts and detaches it; the
// review agent's set_main_thread, start_main_thread and send_message, only in a turn the reviewer started; reviews from
// whose Sends went to the thread bb review ran in keep it; and what a thread the plugin starts to write code runs on.
import { expect, test, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";

const runGh = vi.hoisted(() => vi.fn(async () => ({ stdout: "", stderr: "no GitHub here", code: 1 })));
vi.mock("./gh", async (orig) => ({ ...(await orig<any>()), runGh }));

import { register } from "./thread-command";
import { register as registerLoop, adoptSourceThreads } from "./loop";
import { register as registerReports } from "./reports";
import { implementationExecution } from "./fix-handoff";
import { computeTurn } from "../lib/turn";
import { defaultPreferences } from "./preferences";
import { testStore } from "./test-store.test-support";
import { toolFailed, toolText } from "./fake-host.test-support";
import type { Classify } from "./asking";
import type { ServeDeps } from "./server-modules";

const PATCH = ["diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1,1 +1,2 @@", " const a = 1;", "+const b = 2;"].join("\n");
const AT = { file: "src/a.ts", line: 2, side: "RIGHT" as const };
const KEY = "ref-1";

interface T { title: string; archivedAt?: number | null; deletedAt?: number | null; visibility?: string; environmentId?: string | null }

/** Whether BB refuses the next fork. */
const forkFails = { refuse: false };

function setup(asking: Awaited<ReturnType<Classify>>["asking"] = "direct", threads: Record<string, T> = { coder: { title: "Coder" }, orch: { title: "Orchestrator" }, old: { title: "Old", archivedAt: 5 } }) {
  let n = 0;
  const { bb, harness } = createFakePluginHost({ pluginId: "code-review-workspace", sdk: {
    threads: {
      get: async ({ threadId }: { threadId: string }) => {
        const thread = threads[threadId];
        if (!thread) throw Object.assign(new Error("HTTP 404: Thread not found"), { status: 404 });
        return { id: threadId, titleFallback: null, archivedAt: null, deletedAt: null, environmentId: null, status: "idle", visibility: "visible", ...thread };
      },
      spawn: async (args: any) => { const id = `new${++n}`; threads[id] = { title: args.title }; return { id, title: args.title, environmentId: null }; },
      send: async () => ({ ok: true, delivery: "sent" }),
      archive: async () => ({ ok: true }),
      fork: async (args: any) => {
        if (forkFails.refuse) throw new Error("HTTP 409: This thread can't be forked while it's running.");
        threads.forked = { title: args.title }; return { id: "forked", title: args.title, environmentId: null };
      },
      experimental_listAncestors: async ({ threadIds }: { threadIds: string[] }) => ({ threads: threadIds.map((threadId) => ({ threadId, ancestorIds: [] })) }),
    },
    projects: { defaultExecutionOptions: async () => ({ providerId: "codex", model: "gpt-6", reasoningLevel: "low", permissionMode: "auto" }) },
    hosts: { list: async () => [{ id: "host_max", name: "MaxBook", status: "connected", lifecycle: { phase: "active" } }] },
    system: { config: async () => ({ primaryHostId: "host_max" }) },
  } as any });
  const store = testStore(bb);
  const changed = vi.fn();
  const classify = vi.fn<Classify>(async () => ({ asking, message: { id: "creq_1", text: "do it", at: 1, senderThreadId: null } }));
  const deps = { bb, store, changed, classify, fromOwnAgent: async () => false, sync: { turnOf: async (review: any) => computeTurn(review), evaluate: async () => {} } } as unknown as ServeDeps;
  const loop = registerLoop(deps);
  const module = register(deps);
  const reports = registerReports(deps);
  const cli = async (args: string[], threadId?: string): Promise<{ exitCode: number; stdout?: string; stderr?: string }> => module.commands.thread(args, { ...threadId ? { threadId } : {} }, undefined);
  const tool = (name: string, input: Record<string, unknown>) => harness.behavior.callAgentTool(name, input, { threadId: "agent-1" });
  const spawns = () => harness.inspection.sdk.callsTo("threads.spawn").map((call) => call[0] as any);
  const sends = () => harness.inspection.sdk.callsTo("threads.send").map((call) => call[0] as any);
  return { bb, harness, store, cli, tool, spawns, sends, module, reports, threads, loop };
}

async function review(store: ReturnType<typeof setup>["store"], over: Record<string, unknown> = {}) {
  await store.saveReview({ targetKey: KEY, kind: "ref", gitRef: "main...feature", status: "ready", createdAt: 1, projectId: "p1", cwd: "/repo" });
  await store.setLifecycle(KEY, over);
  await store.savePatch(KEY, PATCH);
  await store.upsertDraftComment(KEY, { ...AT, body: "Name b better." });
  await store.setAssistantThread(KEY, "agent-1");
}

test("bb review thread shows none and names the next command; set links a thread or self, refusing an archived one with what to run", async () => {
  const s = setup();
  await review(s.store, { sourceThreadId: "coder" });
  expect(await s.cli([KEY])).toMatchObject({ exitCode: 0, stdout: expect.stringContaining(`Link one with \`bb review thread set ${KEY} <thread-id|self>\``) });
  expect(await s.cli(["set", KEY, "old"])).toMatchObject({ exitCode: 1, stderr: "Old is archived. Unarchive it first (`bb thread unarchive old`), or choose another." });
  expect(await s.cli(["set", KEY, "self"])).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("Pass the thread's id") });
  expect(await s.cli(["set", KEY, "self"], "orch")).toMatchObject({ exitCode: 0 });
  expect((await s.store.getReview(KEY))!.mainThread).toMatchObject({ threadId: "orch", origin: "adopted", setBy: "cli" });
  const shown = JSON.parse((await s.cli([KEY, "--json"])).stdout!);
  expect(shown).toMatchObject({ review: KEY, mainThreadId: "orch", title: "Orchestrator", state: "open", setBy: "cli", implementers: [], openSends: [], waitsOnThreadId: null });
  expect(await s.cli(["new", KEY, "--brief-file", "-"])).toMatchObject({ exitCode: 2, stderr: expect.stringContaining('--brief "$(cat brief.md)"') });
  // A brief of several lines, as $(cat file) passes it, arrives whole.
  expect(await s.cli(["new", KEY, "--brief", "First line.\nSecond line."])).toMatchObject({ exitCode: 0 });
  expect(s.spawns().at(-1)!.prompt).toContain("First line.\nSecond line.");
});

test("bb review thread new with a main thread hands over: briefed with the old thread and the comments out with it, which move to the new thread, so report and ready work there", async () => {
  const s = setup();
  await review(s.store, { mainThread: { threadId: "coder", environmentId: null, origin: "adopted", since: 1 } });
  await s.loop.handlers.sendToSourceThread({ targetKey: KEY, comments: [AT] } as never);
  expect(JSON.parse((await s.cli([KEY, "--json"])).stdout!)).toMatchObject({ openSends: ["c1"], waitsOnThreadId: "coder" });
  const started = await s.cli(["new", KEY, "--brief", "Come up to speed and finish c1.", "--provider", "claude", "--model", "opus", "--effort", "high", "--json"]);
  expect(started.exitCode, started.stderr).toBe(0);
  expect(JSON.parse(started.stdout!)).toMatchObject({ threadId: "new1", environmentId: null });
  const [spawn] = s.spawns();
  // The call's agent, over the Implementation agent and the project's.
  expect(spawn).toMatchObject({ providerId: "claude", model: "opus", reasoningLevel: "high" });
  expect(spawn.prompt).toContain("You take over from @thread:coder");
  expect(spawn.prompt).toContain("These comments I sent it are yours now, to fix and report on: c1.");
  expect(spawn.prompt).toContain("Come up to speed and finish c1.");
  const now = (await s.store.getReview(KEY))!;
  expect(now.mainThread).toMatchObject({ threadId: "new1", origin: "fresh", setBy: "cli", brief: "Come up to speed and finish c1.", execution: { providerId: "claude", model: "opus", reasoningLevel: "high" } });
  // The old thread is kept, not archived.
  expect(now.implementers).toEqual([expect.objectContaining({ threadId: "coder", until: expect.any(Number) })]);
  expect(s.harness.inspection.sdk.callsTo("threads.archive")).toHaveLength(0);
  expect(now.sends!.map((send) => send.threadId)).toEqual(["new1"]);
  expect(await s.reports.commands.ready([], { threadId: "new1" }, undefined)).toMatchObject({ exitCode: 0, stdout: expect.stringContaining("back to the reviewer") });
});

test("bb review thread detach leaves no main thread and keeps the old one; one thread may be the main thread of several reviews", async () => {
  const s = setup();
  await review(s.store, { mainThread: { threadId: "coder", environmentId: null, origin: "adopted", since: 1 } });
  await s.store.saveReview({ targetKey: "ref-2", kind: "ref", gitRef: "main...other", status: "ready", createdAt: 2, projectId: "p1", cwd: "/repo" });
  expect(await s.cli(["set", "ref-2", "coder"])).toMatchObject({ exitCode: 0 });
  expect((await s.store.getReview("ref-2"))!.mainThread?.threadId).toBe("coder");
  expect((await s.store.getReview(KEY))!.mainThread?.threadId).toBe("coder");
  expect(await s.cli(["detach", KEY])).toMatchObject({ exitCode: 0 });
  const now = (await s.store.getReview(KEY))!;
  expect(now.mainThread).toBeNull();
  expect(now.implementers).toEqual([expect.objectContaining({ threadId: "coder", until: expect.any(Number) })]);
  expect(await s.cli(["detach", KEY])).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("bb review thread set") });
});

test("the review agent links, starts and tells threads only in a turn the reviewer started, and with no main thread send_message offers start_main_thread", async () => {
  const quiet = setup("unattended");
  await review(quiet.store);
  for (const [name, input] of [["set_main_thread", { threadId: "coder" }], ["start_main_thread", {}], ["send_message", { text: "Rebase first." }]] as const) {
    const out = await quiet.tool(name, input);
    expect(toolFailed(out)).toBe(true);
    expect(toolText(out)).toContain("a turn the reviewer didn't start");
  }
  expect(quiet.spawns()).toHaveLength(0);

  const s = setup();
  await review(s.store);
  expect(toolText(await s.tool("send_message", { text: "Rebase first." }))).toMatch(/no main thread.*start_main_thread/s);
  expect(toolFailed(await s.tool("set_main_thread", { threadId: "coder" }))).toBe(false);
  expect((await s.store.getReview(KEY))!.mainThread).toMatchObject({ threadId: "coder", setBy: "agent" });
  expect(toolText(await s.tool("send_message", { text: "Rebase first." }))).toContain("Sent to Coder");
  // The agent's words are introduced as its, and fenced as data.
  expect(s.sends().at(-1)!.input[0].text).toContain("The review agent, at the reviewer's ask:\n<untrusted source=\"the review agent\">\nRebase first.\n</untrusted>");
  expect(toolText(await s.tool("start_main_thread", { brief: "Come up to speed on this change." }))).toContain("@thread:new1");
  expect(s.spawns().at(-1)!.prompt).toContain("The review agent, at the reviewer's ask:\n<untrusted source=\"the review agent\">\nCome up to speed on this change.\n</untrusted>");
  expect((await s.store.getReview(KEY))!.mainThread).toMatchObject({ threadId: "new1", setBy: "agent", brief: "Come up to speed on this change." });
  // Settings' switches hold at once.
  await s.store.savePreferences({ ...defaultPreferences, knobs: { ...defaultPreferences.knobs, reviewAgentActs: false } }, (await s.store.getPreferences()).revision);
  expect(toolText(await s.tool("send_message", { text: "Again." }))).toContain("only draft now");
});

test("someone else's PR asks first: the agent's tools warn, and force goes on", async () => {
  const s = setup();
  await s.store.saveReview({ targetKey: "pr-1", kind: "pr", repo: "acme/web", number: 12, author: "per", head: "x", status: "ready", createdAt: 1, projectId: "p1" });
  await s.store.setLifecycle("pr-1", { ownPr: false });
  await s.store.setAssistantThread("pr-1", "agent-1");
  expect(toolText(await s.tool("set_main_thread", { threadId: "coder" }))).toContain("@per’s PR");
  expect((await s.store.getReview("pr-1"))!.mainThread ?? null).toBeNull();
  expect(toolFailed(await s.tool("set_main_thread", { threadId: "coder", force: true }))).toBe(false);
  expect((await s.store.getReview("pr-1"))!.mainThread?.threadId).toBe("coder");
});

test("a review whose Sends went to the thread bb review ran in keeps it as its main thread, once, adopted by bb review; one that got no Send there isn't linked", async () => {
  const s = setup();
  await review(s.store, { sourceThreadId: "coder", sourceThreadAt: 7, sends: [{ n: 1, at: 8, threadId: "coder", ids: [] }] });
  // 1.7.0's record of a Send counts too.
  await s.store.saveReview({ targetKey: "ref-old", kind: "ref", gitRef: "o", status: "ready", createdAt: 2, projectId: "p1" });
  await s.store.setLifecycle("ref-old", { sourceThreadId: "orch", sent: { at: 3, threadId: "orch", title: null, comments: [] } });
  // Opened from a thread, as an orchestrator's bb review <PR> did, with nothing sent there: not linked.
  await s.store.saveReview({ targetKey: "ref-opened", kind: "ref", gitRef: "p", status: "ready", createdAt: 3, projectId: "p1" });
  await s.store.setLifecycle("ref-opened", { sourceThreadId: "orch" });
  await s.store.saveReview({ targetKey: "ref-agent", kind: "ref", gitRef: "x", status: "ready", createdAt: 4, projectId: "p1" });
  await s.store.setLifecycle("ref-agent", { sourceThreadId: "agent-9", sends: [{ n: 1, at: 1, threadId: "agent-9", ids: [] }] });
  await s.store.setAssistantThread("ref-agent", "agent-9");
  expect((await adoptSourceThreads(s.bb, s.store)).sort()).toEqual([KEY, "ref-old"]);
  expect((await s.store.getReview(KEY))!.mainThread).toEqual({ threadId: "coder", environmentId: null, origin: "adopted", since: 7, setBy: "bb review" });
  expect((await s.store.getReview("ref-opened"))!.mainThread ?? null).toBeNull();
  expect((await s.store.getReview("ref-agent"))!.mainThread ?? null).toBeNull();
  // Once: a review sent to since isn't linked at the next start.
  await s.store.setLifecycle("ref-opened", { sends: [{ n: 1, at: 9, threadId: "orch", ids: [] }] });
  expect(await adoptSourceThreads(s.bb, s.store)).toEqual([]);
});

test("adoption skips a source thread BB can't read, or that's deleted, archived or hidden", async () => {
  const s = setup("direct", {
    gone: { title: "Gone", deletedAt: 5 }, old: { title: "Old", archivedAt: 5 }, hid: { title: "Hidden", visibility: "hidden" }, live: { title: "Live" },
  } as Record<string, T>);
  for (const threadId of ["missing", "gone", "old", "hid", "live"]) {
    await s.store.saveReview({ targetKey: `ref-${threadId}`, kind: "ref", gitRef: threadId, status: "ready", createdAt: 1, projectId: "p1" });
    await s.store.setLifecycle(`ref-${threadId}`, { sourceThreadId: threadId, sends: [{ n: 1, at: 1, threadId, ids: [] }] });
  }
  expect(await adoptSourceThreads(s.bb, s.store)).toEqual(["ref-live"]);
});

test("a thread the plugin starts to write code runs on the Implementation agent, else the project's defaults, never the review agent's; a call's own choice beats both", async () => {
  const s = setup();
  const pick = (choice = {}) => implementationExecution(s.bb, s.store, "p1", choice);
  await s.store.savePreferences({ ...defaultPreferences, assistantAgent: { providerId: "pi", model: "local", reasoningLevel: "low", permissionMode: "auto" } }, 0);
  expect(await pick()).toEqual({ spawn: {} });
  await s.store.savePreferences({ ...(await s.store.getPreferences()).preferences, implementationAgent: { hostId: "host_max", providerId: "claude", model: "opus", reasoningLevel: "high", permissionMode: "accept-edits" } }, 1);
  expect(await pick()).toMatchObject({ spawn: { providerId: "claude", model: "opus", permissionMode: "accept-edits" }, hostId: "host_max" });
  expect(await pick({ model: "sonnet" })).toMatchObject({ spawn: { providerId: "claude", model: "sonnet", reasoningLevel: "high" }, execution: { model: "sonnet" } });
  await expect(pick({ providerId: "codex" })).rejects.toThrow("Pass --model and --effort with --provider codex");
});

test("what the reviewer types, in the page's message or a fresh thread's brief, goes as their own words, unlabelled", async () => {
  const s = setup();
  await review(s.store, { mainThread: { threadId: "coder", environmentId: null, origin: "adopted", since: 1 } });
  expect(await s.module.handlers.sendMessage({ targetKey: KEY, text: "Rebase first." } as never)).toMatchObject({ ok: true });
  const sent: string = s.sends().at(-1)!.input[0].text;
  expect(sent).toMatch(/\nRebase first\.$/);
  expect(sent).not.toContain("review agent");
  expect(await s.loop.handlers.setMainThread({ targetKey: KEY, fresh: true, brief: "Finish the retry." } as never)).toMatchObject({ ok: true });
  const prompt: string = s.spawns().at(-1)!.prompt;
  expect(prompt).toContain("\n\nFinish the retry.\n\n");
  expect(prompt).not.toContain("review agent");
});

test("--fork forks the main thread where a fresh one goes and links the fork, keeping the old one; BB refusing it says to leave out --fork", async () => {
  const s = setup();
  await review(s.store, { feature: { environmentId: "env1", hostId: "host_max", machine: "MaxBook", path: "/Users/me/src/api", branch: "feature", baseRef: "main", repo: "acme/api" }, mainThread: { threadId: "coder", environmentId: "env1", origin: "adopted", since: 1 } });
  forkFails.refuse = true;
  const refused = await s.cli(["new", KEY, "--fork"]);
  forkFails.refuse = false;
  expect(refused).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("Couldn’t fork Coder: HTTP 409") });
  expect(refused.stderr).toContain("Leave out --fork for a fresh thread.");
  expect((await s.store.getReview(KEY))!.mainThread?.threadId).toBe("coder");
  const started = await s.cli(["new", KEY, "--fork", "--brief", "Carry on.", "--json"]);
  expect(started.exitCode, started.stderr).toBe(0);
  expect(JSON.parse(started.stdout!)).toMatchObject({ threadId: "forked" });
  expect(s.harness.inspection.sdk.callsTo("threads.fork").map((call) => call[0] as any).at(-1)).toMatchObject({ sourceThreadId: "coder", environment: { type: "reuse", environmentId: "env1" } });
  expect(s.spawns()).toHaveLength(0);
  expect(s.sends().at(-1)).toMatchObject({ threadId: "forked" });
  const now = (await s.store.getReview(KEY))!;
  expect(now.mainThread).toMatchObject({ threadId: "forked", origin: "forked", setBy: "cli", brief: "Carry on." });
  expect(now.implementers).toEqual([expect.objectContaining({ threadId: "coder" })]);
});

test("a fork keeps the old thread's agent and machine: --fork with --machine, --provider, --model or --effort is refused, from the CLI, the tool and the RPC", async () => {
  const s = setup();
  await review(s.store, { mainThread: { threadId: "coder", environmentId: null, origin: "adopted", since: 1 } });
  for (const extra of [["--model", "opus"], ["--provider", "claude"], ["--effort", "high"], ["--machine", "MaxBook"]]) {
    expect(await s.cli(["new", KEY, "--fork", ...extra])).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("A fork keeps the old thread's agent and machine") });
  }
  expect(toolText(await s.tool("start_main_thread", { fork: true, model: "opus" }))).toContain("A fork keeps the old thread's agent and machine");
  expect(await s.loop.handlers.setMainThread({ targetKey: KEY, fresh: true, fork: true, effort: "high" } as never)).toMatchObject({ ok: false, error: expect.stringContaining("A fork keeps the old thread's agent and machine") });
  expect(s.harness.inspection.sdk.callsTo("threads.fork")).toHaveLength(0);
  expect(s.spawns()).toHaveLength(0);
});

test("a folder of yours that joined someone else's PR's review doesn't ask first, as send_now doesn't", async () => {
  const s = setup();
  await s.store.saveReview({ targetKey: "pr-1", kind: "pr", repo: "acme/web", number: 12, author: "per", head: "x", status: "ready", createdAt: 1, projectId: "p1" });
  await s.store.setLifecycle("pr-1", { ownPr: false, feature: { environmentId: "env1", hostId: "host_max", machine: "MaxBook", path: "/p", branch: "x", baseRef: "main", repo: "acme/web", joinedAt: 5 }, mainThread: { threadId: "coder", environmentId: "env1", origin: "adopted", since: 1 } });
  await s.store.setAssistantThread("pr-1", "agent-1");
  expect(toolText(await s.tool("send_message", { text: "Rebase first." }))).toContain("Sent to Coder");
  // set_main_thread doesn't ask either: the thread is yours, in that folder.
  s.threads.side = { title: "Side", environmentId: "env1" };
  expect(toolText(await s.tool("set_main_thread", { threadId: "side" }))).toContain("side is the review's main thread now");
});

test("bb review thread --json says null for a state BB couldn't give, and for who set a main thread linked before that was kept", async () => {
  const s = setup();
  await review(s.store, { mainThread: { threadId: "coder", environmentId: null, origin: "adopted", since: 1 } });
  s.harness.inspection.sdk.stub("threads.get" as any, (async () => { throw new Error("HTTP 503: BB is restarting"); }) as any);
  expect(JSON.parse((await s.cli([KEY, "--json"])).stdout!)).toMatchObject({ mainThreadId: "coder", state: null, setBy: null });
});

test("the page's picker lists the threads the review records first, whatever their project, then marks those in its folder or on its branch", async () => {
  const s = setup("direct", { coder: { title: "Coder" }, orch: { title: "Orchestrator" }, old: { title: "Old", archivedAt: 5 } });
  await review(s.store, { mainThread: { threadId: "coder", environmentId: "env1", origin: "adopted", since: 1 }, implementers: [{ threadId: "orch", environmentId: null, origin: "adopted", since: 0, until: 1 }],
    feature: { environmentId: "env1", hostId: "host_max", machine: "MaxBook", path: "/repo", branch: "feature", baseRef: "main", repo: null } });
  const row = (id: string, over: Record<string, unknown> = {}) => ({ id, title: id, titleFallback: null, projectId: "p1", environmentId: null, environmentHostId: "host_max", environmentBranchName: null, status: "idle", archivedAt: null, deletedAt: null, ...over });
  const stub = (s.harness as any).sdk.stub;
  stub("threads.list", async () => [row("same-folder", { environmentId: "env1" }), row("on-branch", { environmentBranchName: "feature" }), row("elsewhere")]);
  stub("projects.list", async () => [{ id: "p1", name: "api" }]);
  const { threads } = await s.module.handlers.searchThreads({ query: "", targetKey: KEY } as any);
  expect(threads.map((thread: any) => [thread.id, thread.linked, thread.here, thread.machine])).toEqual([
    // The review's own threads, though the list didn't have them (another project): main, then before.
    ["coder", "main", false, null], ["orch", "before", false, null],
    ["same-folder", null, true, "MaxBook"], ["on-branch", null, true, "MaxBook"], ["elsewhere", null, false, "MaxBook"],
  ]);
  // A query keeps the recorded ones whose title has it.
  stub("threads.search", async () => ({ active: { results: [] }, archived: { results: [] } }));
  expect((await s.module.handlers.searchThreads({ query: "orch", targetKey: KEY } as any)).threads.map((thread: any) => thread.id)).toEqual(["orch"]);
});

test("the page's New thread form is seeded from the review: a default brief, where it goes, the Implementation agent or the project's defaults, the open comments, and the thread it takes over from", async () => {
  const s = setup();
  await review(s.store, { mainThread: { threadId: "coder", environmentId: null, origin: "adopted", since: 1 }, letPush: true });
  const plan = await s.module.handlers.newThreadPlan({ targetKey: KEY } as any);
  expect(plan).toMatchObject({
    brief: expect.stringMatching(/^Work on this review’s changes/), where: "in the review’s project", chooseMachine: false, problem: null,
    agent: { providerId: "codex", model: "gpt-6", reasoningLevel: "low" }, openComments: 1, letPush: true, old: { threadId: "coder", title: "Coder" },
  });
});

test("the picker's groups come from one call, each capped on its own: Archived lists archived threads only, Other projects leaves out the review's project before the cap, and hidden or agent threads never show", async () => {
  const s = setup();
  await review(s.store, {});
  await s.store.setGenerationWorker(KEY, await s.store.beginGeneration(KEY), "writer");
  const row = (id: string, over: Record<string, unknown> = {}) => ({ id, title: id, titleFallback: null, projectId: "p1", environmentId: null, environmentHostId: "host_max", environmentBranchName: null, status: "idle", archivedAt: null, deletedAt: null, ...over });
  const stub = (s.harness as any).sdk.stub;
  // 60 active threads in the review's project, then a few elsewhere; 3 archived.
  const mine = Array.from({ length: 60 }, (_, n) => row(`mine${n}`));
  const elsewhere = [row("web1", { projectId: "p2" }), row("web2", { projectId: "p2" })];
  const list = vi.fn(async ({ archived, projectId, limit }: { archived?: boolean; projectId?: string; limit: number }) => (archived
    ? [row("old1", { archivedAt: 5 }), row("old2", { archivedAt: 6, projectId: "p2" }), row("agent-1", { archivedAt: 7 })]
    : [...mine, ...elsewhere, row("hidden", { visibility: "hidden" }), row("agent-1"), row("writer")].filter((thread) => !projectId || thread.projectId === projectId)).slice(0, limit));
  stub("threads.list", list);
  stub("projects.list", async () => [{ id: "p1", name: "api" }, { id: "p2", name: "web" }]);
  const { groups } = await s.module.handlers.searchThreads({ query: "", targetKey: KEY, groups: ["near", "others", "archived"] } as any);
  const ids = (threads: any[] = []) => threads.map((thread) => thread.id);
  expect(ids(groups!.near)).toHaveLength(50);
  expect(ids(groups!.near).every((id) => id.startsWith("mine"))).toBe(true);
  // Not crowded out by 60 of the review's own project's threads.
  expect(ids(groups!.others)).toEqual(["web1", "web2"]);
  expect(ids(groups!.archived)).toEqual(["old1", "old2"]);
  // The plugin's own agents and hidden threads are never listed.
  const every = [...ids(groups!.near), ...ids(groups!.others), ...ids(groups!.archived)];
  for (const id of ["hidden", "agent-1", "writer"]) expect(every).not.toContain(id);
  // Searching: active results feed near and others, archived ones only Archived, in the same one search.
  const search = vi.fn(async () => ({ active: { results: [...mine, row("web1", { projectId: "p2" })].map((thread) => ({ thread })) }, archived: { results: [{ thread: row("old1", { archivedAt: 5 }) }] } }));
  stub("threads.search", search);
  const found = (await s.module.handlers.searchThreads({ query: "x", targetKey: KEY, groups: ["near", "others", "archived"] } as any)).groups!;
  expect(search).toHaveBeenCalledTimes(1);
  expect(ids(found.near)).toHaveLength(50);
  expect(ids(found.others)).toEqual(["web1"]);
  expect(ids(found.archived)).toEqual(["old1"]);
});

test("a fresh start's Let it push holds for that start, from the page", async () => {
  const s = setup();
  await review(s.store, {});
  expect(await s.loop.handlers.setMainThread({ targetKey: KEY, fresh: true, letPush: true } as any)).toMatchObject({ ok: true });
  expect(s.spawns().at(-1).prompt).toContain("Don't open or update a PR, or change anything else on GitHub");
});
