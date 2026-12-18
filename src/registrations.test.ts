// What the plugin registers with BB: its RPC methods, agent tools, CLI subcommands, event listeners, services and
// schedules, and the tools each kind of thread gets. Moving code between the server's modules changes none of it.
import { test, expect, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type { PluginAgentConfigurationContext } from "@get-bb/plugin-sdk";
import { startPlugin } from "./plugin-store.test-support";
import { merge, SUBCOMMANDS } from "./server-modules";

vi.mock("./store-queue", async (original) => {
  const actual = await original<typeof import("./store-queue")>();
  return { ...actual, queueStore: vi.fn(actual.queueStore) };
});

const context = (threadId: string, pluginId: string | null = "code-review-workspace") => ({
  pluginMetadata: {},
  thread: { id: threadId, title: "Thread", parentThreadId: null, sourceThreadId: null },
  project: { id: "p1", kind: "personal", name: "Personal", gitRemoteUrl: null },
  environment: { id: "env-1", name: null, path: null, workspaceProvisionType: "unmanaged", branchName: null },
  host: { id: "host-1", name: "test-host" },
  provider: { id: "claude-code", model: "opus", capabilities: { supportsNativeUserQuestion: false } },
  origin: { kind: null, pluginId },
}) as PluginAgentConfigurationContext;

test("the plugin registers the same RPC methods, tools, CLI subcommands, listeners, services and schedules", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "code-review-workspace", agentSkillIds: ["code-review-workspace", "code-review-workspace-generate"] });
  const store = await startPlugin(bb);
  const registered = harness.inspection.registrations;

  expect([...registered.rpcMethods].sort()).toMatchInlineSnapshot(`
    [
      "addChapterOpenTime",
      "applyPluginUpdate",
      "approveReady",
      "archiveReview",
      "askAgent",
      "checkFeature",
      "checkFeedback",
      "checkFixes",
      "checkForUpdates",
      "checkPluginUpdates",
      "checkPr",
      "checkRepoAccess",
      "confirmDeferral",
      "deleteFilterView",
      "deleteReview",
      "detachMainThread",
      "digDeeper",
      "discardReplyDraft",
      "dismissBecame",
      "dismissDiscussion",
      "dismissFlagged",
      "dismissFollowed",
      "dismissInstructionSuggestion",
      "dismissKeptBranch",
      "dismissPendingPr",
      "dismissPush",
      "dismissReady",
      "featureBases",
      "followFolderBranch",
      "getAgentDefaults",
      "getAgentLearning",
      "getCheckFailures",
      "getCheckLog",
      "getChecks",
      "getCodeOwners",
      "getConversation",
      "getDraft",
      "getFeedback",
      "getFileContents",
      "getFileViews",
      "getGeneratedFiles",
      "getGhAccounts",
      "getNotPushed",
      "getPrCommits",
      "getPreferences",
      "getProviderModes",
      "getReleaseStatus",
      "getReplyDrafts",
      "getReviewBundle",
      "getReviewThreads",
      "getReviewerNotes",
      "getSetupStatus",
      "getSinceReview",
      "getSourceThread",
      "includeHidden",
      "keepBothReviews",
      "listFilterViews",
      "listMachines",
      "listReviews",
      "mainThreadInfo",
      "markCommentsSeen",
      "markSeen",
      "mergeReviews",
      "moveReview",
      "moveToSummary",
      "needsReviewSection",
      "newConversation",
      "newThreadPlan",
      "noteInserted",
      "openPr",
      "pinReview",
      "push",
      "pushPlan",
      "readAgent",
      "refreshFeedback",
      "refreshReviews",
      "removeDraftComment",
      "renameReview",
      "reopenComment",
      "replyToFeedback",
      "replyToThread",
      "rereview",
      "rerunFocusRun",
      "resolveComment",
      "resolveThread",
      "reviewFolderBranch",
      "reviewThreadChanges",
      "reviews.v1.status",
      "rewriteGuide",
      "runSkipped",
      "saveDraftComment",
      "saveFilterView",
      "savePreferences",
      "saveReplyDraft",
      "saveReviewerNotes",
      "saveSummary",
      "searchThreads",
      "sendApprovalToSourceThread",
      "sendMessage",
      "sendNow",
      "sendToSourceThread",
      "setAutomaticUpdates",
      "setChapterFine",
      "setDoneForMe",
      "setFeatureBase",
      "setFileViewed",
      "setFilesViewed",
      "setLetPush",
      "setMainThread",
      "setNotPushedViewed",
      "setRemovalReason",
      "setReviewPresence",
      "setVerdict",
      "snoozeReview",
      "startConversation",
      "startFixThread",
      "startPass",
      "startReview",
      "startTrackedReview",
      "stopFocusRun",
      "stopGuide",
      "stopPass",
      "submitReview",
      "suggestAssistantInstructions",
      "switchGhAccount",
      "takePendingPr",
      "threadLinks",
      "threadReview",
      "undoAgentChange",
      "unresolveThread",
      "updateFeature",
      "useSuggestedVerdict",
    ]
  `);
  expect(registered.agentTools.map((tool) => tool.name)).toMatchInlineSnapshot(`
    [
      "read_review_patch",
      "list_review_files",
      "list_draft_comments",
      "add_draft_comment",
      "edit_draft_comment",
      "delete_draft_comment",
      "set_review_summary",
      "reply_in_discussion",
      "report_deep_dive",
      "list_feedback",
      "read_changes_since_review",
      "read_pr_context",
      "read_file",
      "assess_feedback",
      "draft_thread_reply",
      "submit_review",
      "post_reply",
      "resolve_thread",
      "github_pr",
      "open_pr",
      "generate_review_guide",
      "send_now",
      "set_main_thread",
      "start_main_thread",
      "send_message",
      "finish_review_pass",
      "push",
      "submit_focus_findings",
      "list_focus_findings",
      "keep_focus_finding",
      "dismiss_focus_finding",
    ]
  `);
  // What agents read of each tool, word for word.
  expect(registered.agentTools.map(({ name, description, instructions, presentation, inputSchema }) => ({ name, description, instructions, presentation, inputSchema }))).toMatchSnapshot();
  // The PR's author reads what posts, and never the guide.
  for (const name of ["add_draft_comment", "set_review_summary", "list_feedback"]) expect(registered.agentTools.find((tool) => tool.name === name)?.instructions).toContain("never sees the guide");
  const said = (name: string) => JSON.stringify(registered.agentTools.find((tool) => tool.name === name));
  // A re-review's suggested summary, and its replies, post too.
  expect(said("assess_feedback")).toContain("never sees the guide");
  expect(said("draft_thread_reply")).toContain("never sees the guide");
  // Findings about a line are line comments first, in a re-review too.
  for (const name of ["set_review_summary", "list_feedback"]) expect(registered.agentTools.find((tool) => tool.name === name)?.instructions).toContain("as a line comment with add_draft_comment first");
  // A problem the guide pointed to, verified, is still a comment: the rule only keeps the guide out of its words.
  expect(registered.agentTools.find((tool) => tool.name === "add_draft_comment")?.instructions).not.toContain("report on concerns it raised");
  // Approve counts what a re-review reads.
  expect(registered.agentTools.find((tool) => tool.name === "set_review_summary")?.instructions).toContain("on a re-review, every one changed since the reviewer's last review");
  const { run: _run, ...cli } = registered.cli!;
  expect(cli).toMatchInlineSnapshot(`
    {
      "commands": [
        {
          "name": "review",
          "summary": "Review this thread's folder, or a PR or ref",
          "usage": "bb review [<pr-url | owner/repo#n | pr-number | git-ref> [--base <ref>]] [--context <text>] [--name <text>]",
        },
        {
          "name": "comment",
          "summary": "List, add, edit, or delete a review's local draft comments; never posts to GitHub",
          "usage": "bb review comment <list | add | edit | delete> <review> [<file>:<line>] [--side LEFT|RIGHT] [--code <text>] [--body <text>] [--severity <severity>] [--evidence <text>] [--pre-existing] [--json]",
        },
        {
          "name": "summary",
          "summary": "Show or write a review's local review summary and suggested verdict; never posts to GitHub",
          "usage": "bb review summary <review> [--json] | [--body <text> [--suggest APPROVE|COMMENT|REQUEST_CHANGES]]",
        },
        {
          "name": "list",
          "summary": "List your reviews, in Needs review's order, with whose turn it is",
          "usage": "bb review list [--json]",
        },
        {
          "name": "pin",
          "summary": "Pin a review in BB's thread list, after your pinned threads, as bb thread pin does a thread",
          "usage": "bb review pin <review> [--json]",
        },
        {
          "name": "unpin",
          "summary": "Unpin a review from BB's thread list, as bb thread unpin does a thread",
          "usage": "bb review unpin <review> [--json]",
        },
        {
          "name": "move",
          "summary": "Move a review into a BB thread-list section, or Threads, as Move to section does; --clear puts it back",
          "usage": "bb review move <review> <section-id | section-name | threads> | --clear [--json]",
        },
        {
          "name": "ask",
          "summary": "Send a message to a review's agent, relayed from this thread, starting the agent if needed",
          "usage": "bb review ask <review> <text>",
        },
        {
          "name": "approve",
          "summary": "Line PRs' approvals up in Needs review for the reviewer's click; never posts",
          "usage": "bb review approve <review…> [--body <text>]",
        },
        {
          "name": "report",
          "summary": "Say what you did with a comment the reviewer sent you, done or declined, or which commit Push pushes",
          "usage": "bb review report <id> done|declined [--note <text>] [--commit <sha>] | --commit <sha>",
        },
        {
          "name": "ready",
          "summary": "Say you've finished with the comments the reviewer sent you, for them to re-review",
          "usage": "bb review ready [<review>]",
        },
        {
          "name": "thread",
          "summary": "Show, set, start or detach a review's implementation thread, the main thread its Sends go to",
          "usage": "bb review thread <review> [--json] | set <review> <thread-id|self> | new <review> [--brief <text>] [--machine <id|name>] [--provider <id>] [--model <id>] [--effort <level>] [--fork] [--with-open-comments] [--json] | detach <review>",
        },
        {
          "name": "update",
          "summary": "Start a review pass on a review's current diff: guide, focuses and a fresh merge; never posts",
          "usage": "bb review update <review> [--notify]",
        },
        {
          "name": "result",
          "summary": "Read a review pass's result: pending, complete, incomplete, failed or stale, with its findings",
          "usage": "bb review result <review> [<pass-id>] [--json]",
        },
        {
          "name": "round",
          "summary": "Deprecated: use update --notify and result",
          "usage": "bb review round start <review> [--retry] | result <review> <round-id>",
        },
        {
          "name": "storage",
          "summary": "Show where the reviews are kept, and move them between SQLite and Postgres",
          "usage": "bb review storage <status | verify | migrate | export-sqlite [--replace-data-db]>",
        },
      ],
      "name": "review",
      "rendersHelp": true,
      "summary": "Open a review of a GitHub PR or local git ref in Code Review Workspace, or change its local draft",
    }
  `);
  // Only the events it listens to: the SDK lists every event it knows.
  expect(Object.fromEntries(Object.entries(registered.threadEventHandlers).filter(([, count]) => count > 0))).toMatchInlineSnapshot(`
    {
      "experimental_environment.removed": 2,
      "experimental_thread.events": 1,
      "interaction.pending": 1,
      "message.cancelled": 4,
      "message.dispatched": 4,
      "thread.active": 2,
      "thread.archived": 2,
      "thread.deleted": 3,
      "thread.failed": 7,
      "thread.idle": 7,
      "thread.unarchived": 1,
    }
  `);
  expect(registered.services.map(({ name }) => name)).toMatchInlineSnapshot(`
    [
      "plugin-updates",
      "review-state",
    ]
  `);
  expect(registered.schedules.map(({ name, cron }) => ({ name, cron }))).toMatchInlineSnapshot(`
    [
      {
        "cron": "17 4 * * *",
        "name": "prune-old-diffs",
      },
    ]
  `);

  // The tools and skills each thread gets: a review's assistant and guide writer, another thread of the plugin's, and yours.
  await store.saveReview({ targetKey: "pr-1", kind: "pr", number: 1, status: "ready", createdAt: 1, projectId: "p1" });
  await store.setAssistantThread("pr-1", "assistant");
  const generation = await store.beginGeneration("pr-1");
  await store.setGenerationWorker("pr-1", generation, "writer");
  const configure = registered.agentConfigurationProvider!;
  const given = (asked: PluginAgentConfigurationContext) => {
    const { tools, skills } = configure(asked);
    return { tools, skills };
  };
  expect({
    assistant: given(context("assistant")),
    writer: given(context("writer")),
    other: given(context("other")),
    yours: given(context("yours", null)),
  }).toMatchInlineSnapshot(`
    {
      "assistant": {
        "skills": [],
        "tools": [
          "read_review_patch",
          "list_review_files",
          "list_draft_comments",
          "add_draft_comment",
          "edit_draft_comment",
          "delete_draft_comment",
          "set_review_summary",
          "reply_in_discussion",
          "report_deep_dive",
          "list_feedback",
          "read_changes_since_review",
          "read_pr_context",
          "read_file",
          "assess_feedback",
          "draft_thread_reply",
          "submit_review",
          "post_reply",
          "resolve_thread",
          "github_pr",
          "open_pr",
          "send_now",
          "set_main_thread",
          "start_main_thread",
          "send_message",
          "push",
        ],
      },
      "other": {
        "skills": [],
        "tools": [],
      },
      "writer": {
        "skills": [
          "code-review-workspace-generate",
        ],
        "tools": [
          "read_review_patch",
          "list_review_files",
          "read_changes_since_review",
          "read_pr_context",
          "generate_review_guide",
        ],
      },
      "yours": {
        "skills": [
          "code-review-workspace",
        ],
        "tools": [],
      },
    }
  `);
});

test("BB's RPC discovery lists what other plugins call, reviews.v1.status and reviewThreadChanges, and none of the panel's methods", async () => {
  const { bb } = createFakePluginHost({ pluginId: "code-review-workspace", agentSkillIds: ["code-review-workspace", "code-review-workspace-generate"] });
  const register = vi.spyOn(bb.rpc, "register");
  await startPlugin(bb);
  const published = register.mock.calls.filter(([, , options]) => options?.experimental_discoverable);
  expect(published.map(([contract]) => Object.keys(contract).sort())).toEqual([["reviewThreadChanges", "reviews.v1.status"]]);
  expect(register.mock.calls.flatMap(([contract]) => Object.keys(contract)).filter((name) => name === "reviewThreadChanges")).toHaveLength(1);
});

test("bb review runs a subcommand by its own name only: a name every object has is a ref to review", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "code-review-workspace" });
  await startPlugin(bb);
  for (const name of ["constructor", "toString", "__proto__"]) {
    // As git answers for any revision this checkout doesn't have.
    expect(await harness.behavior.runCli([name], { projectId: "p1", cwd: process.cwd() })).toEqual({ exitCode: 1, stdout: "", stderr: `fatal: bad revision '${name}'\n` });
  }
});

test("each subcommand bb review's help lists, but review and storage, runs from a module, never as a ref to review", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "code-review-workspace" });
  await startPlugin(bb);
  for (const { name } of SUBCOMMANDS.filter(({ name }) => name !== "review" && name !== "storage")) {
    for (const argv of [[name], [name, "--help"]]) {
      const result = await harness.behavior.runCli(argv, { projectId: "p1", cwd: process.cwd() });
      expect(result.stderr, `bb review ${argv.join(" ")}`).not.toMatch(/bad revision|bb review failed/);
    }
  }
});

test("merging the modules' handlers refuses a name two modules give", () => {
  expect(merge({ a: 1 }, { b: 2 })).toEqual({ a: 1, b: 2 });
  expect(() => merge({ a: 1 }, { b: 2 }, { a: 3 })).toThrow("Two of the server's modules give a.");
});
