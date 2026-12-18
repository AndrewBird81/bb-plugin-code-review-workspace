import { test, expect } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../server";
import { formerWorkerReview } from "./former-workers";
import { testSql, testStore } from "./test-store.test-support";

interface ListedThread { id: string; title: string; originPluginId: string; archivedAt: number | null }
type ListArgs = { archived?: boolean; originPluginId?: string; limit?: number; offset?: number };

async function setup() {
  const answering = new Set<string>();
  // BB's thread list: unarchived threads unless archived is asked for, one page at a time.
  const listed: ListedThread[] = [];
  // BB's thread-list sections; `down` fails reading them.
  const sections: { id: string; name: string }[] & { down?: boolean } = [];
  const { bb, harness } = createFakePluginHost({ pluginId: "code-review-workspace", sdk: { threadSections: { list: async () => { if (sections.down) throw new Error("BB unreachable"); return sections.map((section) => ({ ...section, createdAt: 1, updatedAt: 1 })); } }, threads: {
    stop: async () => ({}), delete: async () => ({ ok: true }),
    list: async ({ archived = false, originPluginId, limit = 50, offset = 0 }: ListArgs = {}) => listed
      .filter((thread) => (thread.archivedAt !== null) === archived && (!originPluginId || thread.originPluginId === originPluginId))
      .slice(offset, offset + limit),
    get: async ({ threadId }: { threadId: string }) => ({ archivedAt: null, deletedAt: null, status: answering.has(threadId) ? "active" : "idle" }),
  } } as any });
  await plugin(bb);
  const store = testStore(bb);
  for (const key of ["pr-1", "pr-2"]) {
    await store.saveReview({ targetKey: key, kind: "pr", number: 1, repo: "acme/web", status: "ready", createdAt: 1 });
    await store.setAssistantThread(key, `assistant-${key}`);
    // A legacy conversation, from before conversations moved into bb threads.
    await testSql(bb).run(`INSERT INTO agent_messages (target_key,role,text,context,created_at) VALUES (?,'user','question',NULL,1)`, [key]);
    await testSql(bb).run(`INSERT INTO agent_threads (target_key,thread_id,created_at) VALUES (?,?,1)`, [key, `worker-${key}`]);
  }
  return { bb, harness, store, answering, listed, sections };
}

test("archiving moves a review out of the queue until it is unarchived, keeping GitHub state", async () => {
  const { bb, harness, store } = await setup();
  await store.setLifecycle("pr-1", { prState: "OPEN", archivedAt: null });
  expect(await harness.behavior.callRpc("archiveReview", { targetKey: "pr-1", archived: true })).toEqual({ ok: true });
  expect(await store.getReview("pr-1")).toMatchObject({ userArchivedAt: expect.any(Number), archivedAt: null, prState: "OPEN" });
  expect(harness.inspection.realtimeSignals.map((s) => s.channel)).toEqual(expect.arrayContaining(["reviews", "review:pr-1"]));
  expect(await harness.behavior.callRpc("archiveReview", { targetKey: "pr-1", archived: false })).toEqual({ ok: true });
  expect((await store.getReview("pr-1"))?.userArchivedAt).toBeNull();

  expect(await harness.behavior.callRpc("archiveReview", { targetKey: "missing", archived: true })).toMatchObject({ ok: false });
  expect(await testSql(bb).get(`SELECT COUNT(*) AS n FROM review_lifecycle WHERE target_key='missing'`)).toEqual({ n: 0 });
});

test("pinning records when, unpinning clears it, and both tell open pages", async () => {
  const { harness, store } = await setup();
  expect(await harness.behavior.callRpc("pinReview", { targetKey: "pr-1", pinned: true })).toEqual({ ok: true });
  expect((await store.getReview("pr-1"))?.pinnedAt).toEqual(expect.any(Number));
  expect((await store.getReview("pr-2"))?.pinnedAt).toBeUndefined();
  expect(harness.inspection.realtimeSignals.map((s) => s.channel)).toEqual(expect.arrayContaining(["reviews", "review:pr-1"]));
  expect(await harness.behavior.callRpc("pinReview", { targetKey: "pr-1", pinned: false })).toEqual({ ok: true });
  expect((await store.getReview("pr-1"))?.pinnedAt).toBeNull();
  expect(await harness.behavior.callRpc("pinReview", { targetKey: "missing", pinned: true })).toMatchObject({ ok: false });
});

test("bb review pin and unpin act as bb thread pin and unpin: one review, its pin kept when pinned again, in Archive refused", async () => {
  const { harness, store } = await setup();
  const cli = (...argv: string[]) => harness.behavior.runCli(argv, { projectId: "p1" });
  expect(await cli("pin", "pr-1")).toEqual({ exitCode: 0, stdout: "Review web#1 (pr-1) pinned.", stderr: "" });
  const pinnedAt = (await store.getReview("pr-1"))?.pinnedAt;
  expect(pinnedAt).toEqual(expect.any(Number));
  expect(harness.inspection.realtimeSignals.map((s) => s.channel)).toEqual(expect.arrayContaining(["reviews", "review:pr-1"]));
  // Pinned again, it keeps its place in Pinned.
  expect(JSON.parse((await cli("pin", "pr-1", "--json")).stdout)).toEqual({ ok: true, review: "pr-1", id: "web#1", pinnedAt, alreadyPinned: true });
  // bb review list says so.
  expect((await cli("list")).stdout.split("\n").find((line) => line.includes(" pr-1 "))).toMatch(/ · pinned$/);
  expect(JSON.parse((await cli("list", "--json")).stdout).reviews.map((row: any) => [row.key, row.pinnedAt])).toEqual(expect.arrayContaining([["pr-1", pinnedAt], ["pr-2", null]]));
  expect(await cli("unpin", "pr-1")).toMatchObject({ exitCode: 0, stdout: "Review web#1 (pr-1) unpinned." });
  expect((await store.getReview("pr-1"))?.pinnedAt).toBeNull();
  expect(JSON.parse((await cli("unpin", "pr-1", "--json")).stdout)).toMatchObject({ ok: true, pinnedAt: null, alreadyUnpinned: true });
  // A review you archived comes back first; a closed PR can't be pinned at all.
  await store.setLifecycle("pr-1", { userArchivedAt: 5 });
  expect(await cli("pin", "pr-1")).toMatchObject({ exitCode: 1, stderr: "Review web#1 (pr-1) is archived. Bring it back with `bb review pr-1`, then pin it." });
  await store.setLifecycle("pr-2", { prState: "CLOSED" });
  expect(JSON.parse((await cli("pin", "pr-2", "--json")).stdout)).toEqual({ ok: false, error: { code: "archived", message: "Review web#1 (pr-2) is in Archive (Closed), so it can't be pinned." } });
  expect((await store.getReview("pr-2"))?.pinnedAt).toBeUndefined();
  // One review, as bb thread pin takes one thread; errors as bb's own --json gives them.
  expect(await cli("pin")).toMatchObject({ exitCode: 2, stderr: expect.stringContaining("usage: bb review pin <review> [--json]") });
  expect(JSON.parse((await cli("pin", "pr-1", "pr-2", "--json")).stdout)).toMatchObject({ ok: false, error: { code: "usage" } });
  expect(JSON.parse((await cli("pin", "nope", "--json")).stdout)).toMatchObject({ ok: false, error: { code: "not_found", message: expect.stringContaining("bb review list") } });
  expect((await cli("pin", "--help")).stdout).toContain("as bb thread pin does a thread");
  // bb review's own help lists them.
  expect((await cli("--help")).stdout).toContain("bb review pin|unpin <review> [--json]");
  // A review's own agent doesn't.
  expect(await harness.behavior.runCli(["pin", "pr-2"], { threadId: "assistant-pr-1", projectId: "p1" })).toMatchObject({ exitCode: 2, stderr: "A review's own agent can't pin or unpin reviews." });
});

test("bb review move acts as Move to section: by id, by name or threads, unpinning it; --clear puts it back; in Archive refused", async () => {
  const { harness, store, sections } = await setup();
  sections.push({ id: "sec_later", name: "Later" }, { id: "sec_a", name: "Twice" }, { id: "sec_b", name: "Twice" });
  const cli = (...argv: string[]) => harness.behavior.runCli(argv, { projectId: "p1" });
  expect(await cli("move", "pr-1", "sec_later")).toEqual({ exitCode: 0, stdout: "Review web#1 (pr-1) moved to Later.", stderr: "" });
  expect((await store.getReview("pr-1"))?.sectionId).toBe("sec_later");
  expect(harness.inspection.realtimeSignals.map((s) => s.channel)).toEqual(expect.arrayContaining(["reviews", "review:pr-1"]));
  // By name, where it is already.
  expect(JSON.parse((await cli("move", "pr-1", "Later", "--json")).stdout)).toEqual({ ok: true, review: "pr-1", id: "web#1", sectionId: "sec_later", alreadyThere: true });
  // bb review list says where.
  expect((await cli("list")).stdout.split("\n").find((line) => line.includes(" pr-1 "))).toMatch(/ · in Later$/);
  expect(JSON.parse((await cli("list", "--json")).stdout).reviews.map((row: any) => [row.key, row.sectionId])).toEqual(expect.arrayContaining([["pr-1", "sec_later"], ["pr-2", null]]));
  // A pinned review leaves Pinned, even into the section it's in.
  await store.setLifecycle("pr-1", { pinnedAt: 5 });
  expect(JSON.parse((await cli("move", "pr-1", "sec_later", "--json")).stdout)).toMatchObject({ ok: true, sectionId: "sec_later", alreadyThere: false });
  expect((await store.getReview("pr-1"))?.pinnedAt).toBeNull();
  expect(await cli("move", "pr-1", "threads")).toMatchObject({ exitCode: 0, stdout: "Review web#1 (pr-1) moved to Threads." });
  expect((await cli("list")).stdout.split("\n").find((line) => line.includes(" pr-1 "))).toMatch(/ · in Threads$/);
  // Pinned, BB shows it in Pinned only, so the list doesn't name its section; --clear unpins it too.
  expect(await cli("pin", "pr-1")).toMatchObject({ exitCode: 0 });
  expect((await cli("list")).stdout.split("\n").find((line) => line.includes(" pr-1 "))).toMatch(/ · pinned$/);
  expect(JSON.parse((await cli("move", "pr-1", "--clear", "--json")).stdout)).toMatchObject({ ok: true, sectionId: null, alreadyThere: false });
  expect(await store.getReview("pr-1")).toMatchObject({ sectionId: null, pinnedAt: null });
  // Sections it can't tell, as bb's own --json gives errors.
  expect(JSON.parse((await cli("move", "pr-1", "Nope", "--json")).stdout)).toEqual({ ok: false, error: { code: "not_found", message: "No section Nope. Sections: \"Later\" (sec_later), \"Twice\" (sec_a), \"Twice\" (sec_b), threads." } });
  expect(JSON.parse((await cli("move", "pr-1", "Twice", "--json")).stdout)).toMatchObject({ ok: false, error: { code: "ambiguous", message: expect.stringContaining("sec_a, sec_b") } });
  expect(JSON.parse((await cli("move", "nope", "Later", "--json")).stdout)).toMatchObject({ ok: false, error: { code: "not_found", message: expect.stringContaining("bb review list") } });
  expect(await cli("move", "pr-1")).toMatchObject({ exitCode: 2, stderr: expect.stringContaining("usage: bb review move <review>") });
  expect(JSON.parse((await cli("move", "pr-1", "Later", "--clear", "--json")).stdout)).toMatchObject({ ok: false, error: { code: "usage" } });
  // BB's sections can't be read: an error as --json promises, nothing moved.
  sections.down = true;
  expect(JSON.parse((await cli("move", "pr-1", "Later", "--json")).stdout)).toEqual({ ok: false, error: { code: "unavailable", message: "Couldn't read BB's sections: Error: BB unreachable" } });
  expect((await store.getReview("pr-1"))?.sectionId).toBeNull();
  sections.down = false;
  // Not for a review in Archive.
  await store.setLifecycle("pr-2", { prState: "CLOSED" });
  expect(JSON.parse((await cli("move", "pr-2", "Later", "--json")).stdout)).toEqual({ ok: false, error: { code: "archived", message: "Review web#1 (pr-2) is in Archive (Closed), so it can't be moved." } });
  expect((await store.getReview("pr-2"))?.sectionId).toBeUndefined();
  expect((await cli("move", "--help")).stdout).toContain("--clear takes it out of its section");
  expect((await cli("--help")).stdout).toContain("bb review move <review> <section>|--clear [--json]");
  // A review's own agent doesn't.
  expect(await harness.behavior.runCli(["move", "pr-2", "Later"], { threadId: "assistant-pr-1", projectId: "p1" })).toMatchObject({ exitCode: 2, stderr: "A review's own agent can't move reviews." });
});

test("moving a review into a section unpins it and tells open pages; null puts it back where it goes by itself", async () => {
  const { harness, store } = await setup();
  await store.setLifecycle("pr-1", { pinnedAt: 5 });
  expect(await harness.behavior.callRpc("moveReview", { targetKey: "pr-1", sectionId: "sec_later" })).toEqual({ ok: true });
  expect(await store.getReview("pr-1")).toMatchObject({ sectionId: "sec_later", pinnedAt: null });
  expect(harness.inspection.realtimeSignals.map((s) => s.channel)).toEqual(expect.arrayContaining(["reviews", "review:pr-1"]));
  expect(await harness.behavior.callRpc("moveReview", { targetKey: "pr-1", sectionId: null })).toEqual({ ok: true });
  expect((await store.getReview("pr-1"))?.sectionId).toBeNull();
  expect(await harness.behavior.callRpc("moveReview", { targetKey: "missing", sectionId: "threads" })).toMatchObject({ ok: false });
});

test("Needs review's section is made once, a section already named so is taken, and a deleted one is made again only when asked", async () => {
  const sections: { id: string; name: string }[] = [{ id: "sec_a", name: "Later" }];
  const created: string[] = [];
  const { bb, harness } = createFakePluginHost({ pluginId: "code-review-workspace", sdk: { threadSections: {
    list: async () => sections.map((section) => ({ ...section, createdAt: 1, updatedAt: 1 })),
    create: async ({ name }: { name: string }) => { const section = { id: `sec_${created.length + 1}`, name }; created.push(section.id); sections.push(section); return { ...section, createdAt: 1, updatedAt: 1 }; },
  } } as any });
  await plugin(bb);
  // Two windows at once make one.
  const [first, second] = await Promise.all([harness.behavior.callRpc("needsReviewSection", {}), harness.behavior.callRpc("needsReviewSection", {})]);
  expect(first).toEqual({ sectionId: "sec_1" });
  expect(second).toEqual({ sectionId: "sec_1" });
  expect(created).toEqual(["sec_1"]);
  // Deleted in BB: kept as it was, so the page falls back, until Settings asks for it again.
  sections.splice(1);
  expect(await harness.behavior.callRpc("needsReviewSection", {})).toEqual({ sectionId: "sec_1" });
  expect(await harness.behavior.callRpc("needsReviewSection", { recreate: true })).toEqual({ sectionId: "sec_2" });
  // One you made yourself, by that name, is taken rather than another made.
  sections.splice(1, 1, { id: "sec_mine", name: "Needs review" });
  expect(await harness.behavior.callRpc("needsReviewSection", { recreate: true })).toEqual({ sectionId: "sec_mine" });
  expect(created).toEqual(["sec_1", "sec_2"]);
});

test("renaming keeps your name for the review, trimmed, and tells open pages; an empty name, or the PR's title, puts the title back", async () => {
  const { harness, store } = await setup();
  await store.saveReview({ targetKey: "pr-1", kind: "pr", number: 1, repo: "acme/web", title: "Expire cache entries", status: "ready", createdAt: 1 });
  expect(await harness.behavior.callRpc("renameReview", { targetKey: "pr-1", name: "  Cache expiry  " })).toEqual({ ok: true });
  expect(await store.getReview("pr-1")).toMatchObject({ name: "Cache expiry", title: "Expire cache entries" });
  expect((await store.getReview("pr-2"))?.name).toBeUndefined();
  expect(harness.inspection.realtimeSignals.map((s) => s.channel)).toEqual(expect.arrayContaining(["reviews", "review:pr-1"]));
  expect(await harness.behavior.callRpc("renameReview", { targetKey: "pr-1", name: "Expire cache entries" })).toEqual({ ok: true });
  expect((await store.getReview("pr-1"))?.name).toBeNull();
  await harness.behavior.callRpc("renameReview", { targetKey: "pr-1", name: "Cache expiry" });
  expect(await harness.behavior.callRpc("renameReview", { targetKey: "pr-1", name: " " })).toEqual({ ok: true });
  expect((await store.getReview("pr-1"))?.name).toBeNull();
  // As long as a guide's title, at most.
  await expect(harness.behavior.callRpc("renameReview", { targetKey: "pr-1", name: "x".repeat(121) })).rejects.toThrow();
  expect(await harness.behavior.callRpc("renameReview", { targetKey: "missing", name: "Anything" })).toMatchObject({ ok: false });
});

test("deleting a review removes its data, queued notification, and hidden worker, and nothing else", async () => {
  const { bb, harness, store } = await setup();
  await bb.storage.kv.set("needs-you:pending:pr-1", { targetKey: "pr-1" });
  await bb.storage.kv.set("needs-you:clock:pr-1", 5);
  await bb.storage.kv.set("needs-you:clock:pr-2", 5);

  expect(await harness.behavior.callRpc("deleteReview", { targetKey: "pr-1" })).toEqual({ ok: true });
  expect(await store.getReview("pr-1")).toBeNull();
  expect(await store.listAgentMessages("pr-1")).toEqual([]);
  expect(await store.getReview("pr-2")).not.toBeNull();
  expect(await store.getAssistantThread("pr-2")).toBe("assistant-pr-2");
  expect(await store.getAgentThread("pr-2")).toBe("worker-pr-2");
  expect(await bb.storage.kv.list("needs-you:")).toEqual(["needs-you:clock:pr-2"]);
  expect(harness.inspection.sdk.callsTo("threads.stop")).toEqual([[{ threadId: "assistant-pr-1" }], [{ threadId: "worker-pr-1" }]]);
  expect(harness.inspection.sdk.callsTo("threads.delete")).toEqual([[{ threadId: "assistant-pr-1", childThreadsConfirmed: false }], [{ threadId: "worker-pr-1", childThreadsConfirmed: false }]]);
  expect(harness.inspection.realtimeSignals.map((s) => s.channel)).toEqual(expect.arrayContaining(["reviews", "review:pr-1"]));

  // Repeating the delete (another window, double click) is harmless.
  expect(await harness.behavior.callRpc("deleteReview", { targetKey: "pr-1" })).toEqual({ ok: true });
  expect(harness.inspection.sdk.callsTo("threads.delete")).toHaveLength(2);
});

// bug bash LIV-4: a page saving after another window deleted the review wrote rows Delete could no longer remove, and
// they came back when the PR was reviewed again.
test("a summary, verdict, viewed mark or reply draft saved after the review was deleted writes nothing", async () => {
  const { bb, harness, store } = await setup();
  expect(await harness.behavior.callRpc("deleteReview", { targetKey: "pr-1" })).toEqual({ ok: true });
  const rows = async (table: string) => (await testSql(bb).get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE target_key='pr-1'`))!.n;
  await expect(harness.behavior.callRpc("saveSummary", { targetKey: "pr-1", body: "Old summary from the deleted review." })).rejects.toThrow("This review no longer exists.");
  await expect(harness.behavior.callRpc("setVerdict", { targetKey: "pr-1", verdict: "REQUEST_CHANGES" })).rejects.toThrow("This review no longer exists.");
  expect(await harness.behavior.callRpc("setFilesViewed", { targetKey: "pr-1", files: ["a.ts"], viewed: false, previous: [{ file: "a.ts", hash: "h", viewedAt: 1 }] })).toEqual({ ok: false });
  expect(await harness.behavior.callRpc("setFileViewed", { targetKey: "pr-1", file: "a.ts", viewed: false })).toEqual({ ok: false });
  expect(await harness.behavior.callRpc("saveReplyDraft", { targetKey: "pr-1", threadId: "t1", body: "Thanks." })).toEqual({ ok: false });
  for (const table of ["drafts", "review_lifecycle", "file_views", "reply_drafts"]) expect(await rows(table), table).toBe(0);
  // Started again, the review doesn't show the deleted one's summary and verdict.
  await store.saveReview({ targetKey: "pr-1", kind: "pr", number: 1, repo: "acme/web", status: "ready", createdAt: 2 });
  expect(await store.getDraft("pr-1")).toMatchObject({ body: "", verdict: "COMMENT" });
  // The other review still saves.
  expect(await harness.behavior.callRpc("saveReplyDraft", { targetKey: "pr-2", threadId: "t1", body: "Thanks." })).toEqual({ ok: true });
});

test("a missing worker thread doesn't block deleting the review", async () => {
  const { harness, store } = await setup();
  harness.inspection.sdk.stub("threads.delete", async () => { throw new Error("HTTP 404: Thread not found"); });
  expect(await harness.behavior.callRpc("deleteReview", { targetKey: "pr-1" })).toEqual({ ok: true });
  expect(await store.getReview("pr-1")).toBeNull();
  expect(harness.inspection.logEntries.filter((entry) => entry.level === "warn")).toEqual([]);
});

// A thread whose delete failed for another reason survived unrecorded, so it ran as an ordinary thread on any review
// (80-fixes, 70-review-correctness #2's second half).
test("a review thread that a delete leaves behind is kept to the deleted review; a missing or deleted one isn't recorded", async () => {
  const { bb, harness } = await setup();
  harness.inspection.sdk.stub("threads.delete", async ({ threadId }: { threadId: string }) => {
    if (threadId === "assistant-pr-1") throw new Error("HTTP 500: Internal error");
    if (threadId === "worker-pr-1") throw new Error("HTTP 404: Thread not found");
    return { ok: true };
  });
  expect(await harness.behavior.callRpc("deleteReview", { targetKey: "pr-1" })).toEqual({ ok: true });
  expect([await formerWorkerReview(bb, "assistant-pr-1"), await formerWorkerReview(bb, "worker-pr-1")]).toEqual(["pr-1", null]);
  expect(await harness.behavior.runCli(["summary", "pr-2", "--body", "injected"], { threadId: "assistant-pr-1", projectId: "p1" })).toMatchObject({ exitCode: 2, stderr: expect.stringContaining("only its own review") });
  expect(await harness.behavior.callRpc("deleteReview", { targetKey: "pr-2" })).toEqual({ ok: true });
  expect([await formerWorkerReview(bb, "assistant-pr-2"), await formerWorkerReview(bb, "worker-pr-2")]).toEqual([null, null]);
});

test("a review can't be deleted while its guide is generating or an answer is in progress", async () => {
  const { harness, store, answering } = await setup();
  await store.beginGeneration("pr-1");
  expect(await harness.behavior.callRpc("deleteReview", { targetKey: "pr-1" })).toMatchObject({ ok: false, error: expect.stringContaining("generating") });
  expect(await store.getReview("pr-1")).not.toBeNull();

  answering.add("assistant-pr-2");
  expect(await harness.behavior.callRpc("deleteReview", { targetKey: "pr-2" })).toMatchObject({ ok: false, error: expect.stringContaining("assistant") });
  expect(await store.getReview("pr-2")).not.toBeNull();
  answering.delete("assistant-pr-2");
  expect(await harness.behavior.callRpc("deleteReview", { targetKey: "pr-2" })).toEqual({ ok: true });
  expect(harness.inspection.sdk.callsTo("threads.delete").map(([args]) => (args as any).threadId)).toEqual(["assistant-pr-2", "worker-pr-2"]);
});

test("deleting a review deletes its guide writers, the current one and older archived ones, and no one else's", async () => {
  const { harness, store, listed } = await setup();
  await store.setGenerationWorker("pr-1", await store.beginGeneration("pr-1"), "writer-now");
  await store.saveReview({ ...(await store.getReview("pr-1"))!, status: "ready" });
  const writer = (id: string, title: string, archivedAt: number | null = null, originPluginId = "code-review-workspace") => ({ id, title, originPluginId, archivedAt });
  // More of this plugin's threads than fit on one page.
  for (let i = 0; i < 450; i++) listed.push(writer(`other-${i}`, `Generate guide: pr-other-${i}`, i % 2 ? 1 : null));
  listed.push(writer("writer-now", "Generate guide: pr-1"), writer("writer-old", "Generate guide: pr-1", 5),
    writer("writer-pr-2", "Generate guide: pr-2"), writer("writer-pr-10", "Generate guide: pr-10", 5), writer("lookalike", "Generate guide: pr-1", null, "other-plugin"));
  expect(await harness.behavior.callRpc("deleteReview", { targetKey: "pr-1" })).toEqual({ ok: true });
  const deleted = harness.inspection.sdk.callsTo("threads.delete").map(([args]) => (args as { threadId: string }).threadId);
  expect(deleted.sort()).toEqual(["assistant-pr-1", "worker-pr-1", "writer-now", "writer-old"]);
  expect(harness.inspection.sdk.callsTo("threads.stop").map(([args]) => (args as { threadId: string }).threadId).sort()).toEqual(deleted);
  expect(harness.inspection.logEntries.filter((entry) => entry.level === "warn")).toEqual([]);
});
