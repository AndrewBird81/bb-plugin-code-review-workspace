// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { defaultPreferences } from "../src/preferences";
import { patchReviewState } from "../lib/panel-state";
import { TOUCH_CONTROL } from "./touch";
import type { FeatureCheck } from "../src/feature-review";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("@pierre/diffs/react", () => ({ FileDiff: () => <div data-testid="filediff" /> }));

afterEach(() => { cleanup(); localStorage.clear(); sessionStorage.clear(); vi.clearAllMocks(); });

const KEY = "br-1";
const patch = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+aa\n";
const guide = { title: "Snooze flaky checks", intent: "Snoozes checks.", unplacedFiles: [] as string[], sections: [{ id: "c1", title: "Snooze", overview: "", diffs: [{ file: "src/a.ts" }] }] };
const feature = { environmentId: "env1", hostId: "host_max", machine: "MaxBook", path: "/Users/me/src/api", branch: "bb/snooze-checks-thr_ab12", baseRef: "main", repo: "acme/api" };
const local = { targetKey: KEY, kind: "ref", gitRef: feature.branch, status: "ready", createdAt: 1, title: "Snooze flaky checks", feature, mainThread: { threadId: "main", environmentId: "env1", origin: "adopted", since: 1 } };
const nothing: FeatureCheck = { state: "current", alsoActive: [], hidden: [], flagged: [] };

async function renderWorkspace(rpc: Record<string, unknown>, review: Record<string, unknown> = local, knobs: Record<string, boolean> = {}, activeId = "c1") {
  patchReviewState(KEY, { activeId });
  const app = await loadPluginApp(() => import("../app"));
  const handlers = {
    setReviewPresence: () => ({ ok: true }),
    getReviewBundle: vi.fn(() => ({ review, guide: structuredClone(guide), patch, revision: "r1" })),
    getChecks: () => ({ bucket: "none", checks: [] }),
    getPreferences: () => ({ preferences: { ...defaultPreferences, knobs: { ...defaultPreferences.knobs, ...knobs } }, revision: 0 }),
    getFileViews: () => ({ views: [] }),
    checkRepoAccess: () => ({ accessible: true, repo: "acme/api", account: "me" }),
    checkForUpdates: () => ({ hasNewCommits: false }),
    getDraft: () => ({ draft: { targetKey: KEY, verdict: "COMMENT", body: "", comments: [] }, stale: [] }),
    getReviewerNotes: () => ({ body: "", revision: 0 }),
    getConversation: () => ({ threadId: null, legacy: [], defaults: null }),
    getGhAccounts: () => ({ active: "me", accounts: [{ login: "me", active: true }] }),
    getSourceThread: () => ({ thread: null }),
    markSeen: () => ({ ok: true }),
    ...rpc,
  };
  const slot = renderSlot(app.navPanels[0]!, { subPath: KEY }, { rpc: handlers as any });
  if (activeId === "c1") await slot.findByTestId("filediff");
  else await slot.findAllByText("Snooze flaky checks");
  return { slot, rpc: handlers };
}
type Slot = Awaited<ReturnType<typeof renderWorkspace>>["slot"];
const notice = (slot: Slot, text: string | RegExp) => slot.getByText(text).closest<HTMLElement>("[role]")!;

test("a changed folder says how many files, with Update review, which starts a review pass", async () => {
  const checkFeature = vi.fn(() => ({ ...nothing, state: "changed", changedFiles: 3 }));
  const startPass = vi.fn(() => ({ ok: true, passId: "p1" }));
  const updateFeature = vi.fn(() => ({ ok: true }));
  const { slot, rpc } = await renderWorkspace({ checkFeature, startPass, updateFeature });
  const text = "3 files changed since your last update.";
  await slot.findByText(text);
  expect(notice(slot, text).querySelector("svg")?.getAttribute("data-icon")).toBe("FileDiff");
  const update = within(notice(slot, text)).getByRole("button", { name: "Update review" });
  expect(update.className.split(" ")).toEqual(expect.arrayContaining(TOUCH_CONTROL.split(" ")));
  fireEvent.click(update);
  await waitFor(() => expect(startPass).toHaveBeenCalledWith({ targetKey: KEY }));
  expect(updateFeature).not.toHaveBeenCalled();
  // The review reads itself again: the pass's stage.
  await waitFor(() => expect(rpc.getReviewBundle.mock.calls.length).toBeGreaterThan(1));
  expect(slot.queryByRole("button", { name: "Update guide" })).toBeNull();
  // Its folder is asked about again when the review, or the folder, changes.
  await slot.emitRealtime(`folder:${KEY}`, {});
  await waitFor(() => expect(checkFeature.mock.calls.length).toBeGreaterThan(1));
  slot.lifecycle.unmount();
});

test("with Say when the code changed off, a changed folder says nothing", async () => {
  const { slot } = await renderWorkspace({ checkFeature: () => ({ ...nothing, state: "changed", changedFiles: 3 }) }, local, { localDiffChanges: false });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(slot.queryByText(/changed since your last update/)).toBeNull();
  slot.lifecycle.unmount();
});

test("a folder on another branch pauses the review, in the info tone: New review for it, filled, or a quiet Follow it instead, or its review ↗ once it has one", async () => {
  const reviewFolderBranch = vi.fn(() => ({ ok: true, targetKey: "br-2" }));
  const followFolderBranch = vi.fn(() => ({ ok: true }));
  const { slot } = await renderWorkspace({ checkFeature: () => ({ ...nothing, state: "paused", branch: "bb/fix-docs-thr_cd34" }), reviewFolderBranch, followFolderBranch });
  const paused = await slot.findByRole("status", { name: "Review paused" });
  expect(paused.textContent).toContain("Folder moved to fix-docs, a new branch. This review stays with snooze-checks.");
  expect(paused.className).toContain("bg-primary/5");
  // A branch's name never breaks across lines.
  expect(within(paused).getByText("fix-docs").className).toContain("whitespace-nowrap");
  expect(within(paused).getAllByRole("button").map((button) => button.textContent)).toEqual(["New review for it", "Follow it instead"]);
  expect(within(paused).getByRole("button", { name: "New review for it" }).className).toContain("bg-primary");
  expect(within(paused).getByRole("button", { name: "Follow it instead" }).className).not.toContain("border");
  fireEvent.click(within(paused).getByRole("button", { name: "Follow it instead" }));
  await waitFor(() => expect(followFolderBranch).toHaveBeenCalledWith({ targetKey: KEY }));
  fireEvent.click(within(paused).getByRole("button", { name: "New review for it" }));
  await waitFor(() => expect(reviewFolderBranch).toHaveBeenCalledWith({ targetKey: KEY }));
  slot.lifecycle.unmount();
  cleanup();

  const opening = vi.fn();
  const existing = await renderWorkspace({ checkFeature: () => ({ ...nothing, state: "paused", branch: "bb/fix-docs-thr_cd34", branchReview: "br-2" }), reviewFolderBranch: opening });
  fireEvent.click(within(await existing.slot.findByRole("status", { name: "Review paused" })).getByRole("button", { name: "fix-docs review" }));
  expect(opening).not.toHaveBeenCalled();
  existing.slot.lifecycle.unmount();
});

test("a review that followed its renamed branch says so, and the id it had, which still opens it, with Got it", async () => {
  const dismissFollowed = vi.fn(() => ({ ok: true }));
  const { slot } = await renderWorkspace({ checkFeature: () => nothing, dismissFollowed }, { ...local, followed: { from: "feat/qa", branch: "feat/nice", at: 1 } });
  const followed = await slot.findByRole("status", { name: "Branch renamed" });
  expect(followed.textContent).toContain("Now following feat/nice. It was api:feat/qa, which still opens it.");
  fireEvent.click(within(followed).getByRole("button", { name: "Got it" }));
  await waitFor(() => expect(dismissFollowed).toHaveBeenCalledWith({ targetKey: KEY }));
  slot.lifecycle.unmount();
});

test("an offline machine is said calmly, with Check again", async () => {
  const asking = vi.fn(() => ({ ...nothing, state: "offline", message: "MaxBook is offline." }));
  const offline = await renderWorkspace({ checkFeature: asking });
  const asleep = (await offline.slot.findByText("MaxBook is offline. This is the folder as last read.")).closest<HTMLElement>("[role]")!;
  expect(asleep.querySelector("svg")?.getAttribute("data-icon")).toBe("WifiOff");
  expect(asleep.className).not.toContain("warning");
  fireEvent.click(within(asleep).getByRole("button", { name: "Check again" }));
  await waitFor(() => expect(asking.mock.calls.length).toBeGreaterThan(1));
  offline.slot.lifecycle.unmount();
});

test("a removed folder says so, with Archive until it's archived", async () => {
  const archiveReview = vi.fn(() => ({ ok: true }));
  const { slot } = await renderWorkspace({ checkFeature: () => ({ ...nothing, state: "gone" }), archiveReview }, { ...local, feature: { ...feature, folderGone: true } });
  // Its main thread worked there: a Send starts a fresh one.
  const text = "BB removed this folder. The review keeps its last changes and your comments. Your next Send starts a fresh thread from snooze-checks.";
  await slot.findByText(text);
  fireEvent.click(within(notice(slot, text)).getByRole("button", { name: "Archive" }));
  await waitFor(() => expect(archiveReview).toHaveBeenCalledWith({ targetKey: KEY, archived: true }));
  slot.lifecycle.unmount();
  cleanup();
  const archived = await renderWorkspace({ checkFeature: () => ({ ...nothing, state: "gone" }) }, { ...local, archivedAt: 5, feature: { ...feature, folderGone: true } });
  const done = notice(archived.slot, await archived.slot.findByText("BB removed this folder. The review keeps its last changes.").then((el) => el.textContent!));
  expect(within(done).queryByRole("button")).toBeNull();
  archived.slot.lifecycle.unmount();
});

test("Changed leads the rest; Got it quiets a committed secret; each secret is sent only by a button naming it, and binaries by Include", async () => {
  const includeHidden = vi.fn(() => ({ ok: true }));
  const dismissFlagged = vi.fn(() => ({ ok: true }));
  const check: FeatureCheck = {
    ...nothing, state: "changed", changedFiles: 2,
    hidden: [{ path: ".env.local", reason: "secret" }, { path: "certs/dev.pem", reason: "secret" }, { path: "logo.png", reason: "binary" }, { path: "dump.sql", reason: "large" }],
    flagged: ["config/.env.production"],
    alsoActive: [{ threadId: "thr_docs", title: "Fix the docs" }],
  };
  const offer = { key: "pr-abc-7", number: 7, url: "https://github.com/acme/api/pull/7", moves: { comments: 1, summary: false, sends: 0 } };
  const { slot } = await renderWorkspace({ checkFeature: () => check, includeHidden, dismissFlagged }, { ...local, prOffer: offer });
  // The banner needed on every visit leads, the rest under +N.
  await slot.findByText("2 files changed since your last update.");
  expect(slot.queryByText("config/.env.production looks like a secret and is committed. Check it belongs in the repo.")).toBeNull();
  fireEvent.click(slot.getByRole("button", { name: "6 more notices" }));
  const order = Array.from(document.querySelectorAll<HTMLElement>("[aria-live=polite] > [role]")).map((row) => row.getAttribute("aria-label") ?? row.textContent!.slice(0, 20));
  expect(order).toEqual(["Folder changed", "config/.env.producti", "PR #7 has its own re", "File not shown", "File not shown", "Files not shown", "Also editing this folder"]);
  fireEvent.click(within(notice(slot, "config/.env.production looks like a secret and is committed. Check it belongs in the repo.")).getByRole("button", { name: "Got it" }));
  await waitFor(() => expect(dismissFlagged).toHaveBeenCalledWith({ targetKey: KEY, files: ["config/.env.production"] }));
  fireEvent.click(within(notice(slot, ".env.local looks like a secret, so it isn’t shown or sent to agents.")).getByRole("button", { name: "Send .env.local to agents" }));
  await waitFor(() => expect(includeHidden).toHaveBeenCalledWith({ targetKey: KEY, files: [".env.local"], included: true }));
  // Its name whole on the button, its path in the text, the hover and the button's name.
  const pem = within(notice(slot, "certs/dev.pem looks like a secret, so it isn’t shown or sent to agents.")).getByRole("button", { name: "Send dev.pem to agents (certs/dev.pem)" });
  expect(pem.textContent).toBe("Send dev.pem to agents");
  expect(within(pem).getByText("Send dev.pem to agents").getAttribute("title")).toBe("certs/dev.pem");
  expect(pem.className).not.toContain("max-w-64");
  const rest = notice(slot, "2 files aren’t shown: logo.png and dump.sql.");
  fireEvent.click(within(rest).getByRole("button", { name: "Include logo.png" }));
  await waitFor(() => expect(includeHidden).toHaveBeenLastCalledWith({ targetKey: KEY, files: ["logo.png"], included: true }));
  const active = slot.getByRole("status", { name: "Also editing this folder" });
  expect(active.textContent).toBe("Fix the docs is also editing this folder; its changes are in this review.Fix the docs ↗");
  expect(within(active).getByRole("button", { name: "Fix the docs" })).toBeTruthy();
  slot.lifecycle.unmount();
});

test("other threads editing the folder: the first named, the rest listed from “N more”", async () => {
  const check: FeatureCheck = { ...nothing, alsoActive: [{ threadId: "thr_docs", title: "Fix the docs" }, { threadId: "thr_deps", title: "Bump deps" }, { threadId: "thr_ci", title: "Fix CI" }] };
  const { slot } = await renderWorkspace({ checkFeature: () => check });
  const active = await slot.findByRole("status", { name: "Also editing this folder" });
  // Beside the others, Open names the one it opens.
  expect(active.textContent).toBe("Fix the docs and 2 more are also editing this folder; their changes are in this review.Fix the docs ↗");
  fireEvent.click(within(active).getByRole("button", { name: "2 more" }));
  const list = await within(document.body).findByRole("list", { name: "Also editing this folder" });
  expect(within(list).getAllByRole("button").map((button) => button.textContent)).toEqual(["Bump deps", "Fix CI"]);
  slot.lifecycle.unmount();
});

test("a review that isn't of a folder, or became its PR's and lost its folder, asks nothing about one", async () => {
  const checkFeature = vi.fn(() => nothing);
  const pr = await renderWorkspace({ checkFeature }, { ...local, kind: "pr", repo: "acme/api", number: 7, headSha: "c0ffee", feature: { ...feature, folderGone: true } });
  await new Promise((resolve) => setTimeout(resolve, 50));
  pr.slot.lifecycle.unmount();
  cleanup();
  const ref = await renderWorkspace({ checkFeature }, { targetKey: KEY, kind: "ref", gitRef: "HEAD", cwd: "/repo", status: "ready", createdAt: 1 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(checkFeature).not.toHaveBeenCalled();
  ref.slot.lifecycle.unmount();
});

test("after Update, a guide written before it says so, after Changed; one Update review answers both, and Rewrite guide isn't a notice's", async () => {
  const rewriteGuide = vi.fn(() => ({ ok: true }));
  const startPass = vi.fn(() => ({ ok: true, passId: "p1" }));
  const review = { ...local, feature: { ...feature, guideOlderThanDiff: "update" } };
  const { slot } = await renderWorkspace({ checkFeature: () => ({ ...nothing, state: "changed", changedFiles: 1 }), rewriteGuide, startPass }, review);
  const text = "The guide was written before your last Update.";
  // Changed first: it's what Update answers.
  const more = await slot.findByRole("button", { name: "1 more notice" });
  const shown = within(more.closest<HTMLElement>("[aria-live]")!);
  fireEvent.click(more);
  await slot.findByText(text);
  expect(shown.getAllByRole("status").map((row) => row.getAttribute("aria-label"))).toEqual(["Folder changed", "Guide out of date"]);
  expect(shown.getAllByRole("button", { name: "Update review" })).toHaveLength(1);
  expect(within(notice(slot, text)).queryByRole("button")).toBeNull();
  expect(shown.queryByRole("button", { name: "Rewrite guide" })).toBeNull();
  fireEvent.click(shown.getByRole("button", { name: "Update review" }));
  await waitFor(() => expect(startPass).toHaveBeenCalledWith({ targetKey: KEY }));
  expect(rewriteGuide).not.toHaveBeenCalled();
  slot.lifecycle.unmount();
  cleanup();

  // While the guide is being written, its own notice says so instead; and the review can't update once the folder's gone
  // or the review's archived, so it isn't offered.
  for (const [rpc, shown] of [
    [{ checkFeature: () => nothing }, { ...review, status: "generating" }],
    [{ checkFeature: () => ({ ...nothing, state: "gone", message: "BB removed this folder." }) }, review],
    [{ checkFeature: () => nothing }, { ...review, archivedAt: 5 }],
    [{ checkFeature: () => nothing }, { ...review, userArchivedAt: 5 }],
  ] as const) {
    const quiet = await renderWorkspace(rpc, shown);
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Not under +N either.
    const more = quiet.slot.queryByRole("button", { name: /more notices?$/ });
    if (more) fireEvent.click(more);
    expect(quiet.slot.queryByText(text)).toBeNull();
    quiet.slot.lifecycle.unmount();
    cleanup();
  }

  // After Include or Keep out, it says what changed.
  const included = await renderWorkspace({ checkFeature: () => nothing }, { ...local, feature: { ...feature, guideOlderThanDiff: "include" } });
  expect(await included.slot.findByText("The guide was written before you changed which files are shown.")).toBeTruthy();
  included.slot.lifecycle.unmount();
  cleanup();

  // A PR's review its folder updated to the PR's new head says so too.
  const pr = await renderWorkspace({ checkFeature: () => nothing }, { ...review, kind: "pr", repo: "acme/api", number: 7, headSha: "c0ffee", ownPr: true });
  expect(await pr.slot.findByText(text)).toBeTruthy();
  pr.slot.lifecycle.unmount();
  cleanup();

  // Updated on its own as your Push landed, which you didn't click; or its PR's diff wasn't the local changes'.
  for (const [flag, said] of [["push", "The guide was written before the PR’s latest commits."], ["pr", "The guide was written for the local changes, before the PR."]] as const) {
    const flagged = await renderWorkspace({ checkFeature: () => nothing, rewriteGuide }, { ...review, kind: "pr", repo: "acme/api", number: 7, headSha: "c0ffee", ownPr: true, feature: { ...feature, guideOlderThanDiff: flag } });
    await flagged.slot.findByText(said);
    expect(within(notice(flagged.slot, said)).getByRole("button", { name: "Update review" })).toBeTruthy();
    flagged.slot.lifecycle.unmount();
    cleanup();
  }
});

test("a PR's review whose folder has files not on GitHub yet says how many, on which machine, as the navigator does, with Review them, but not on Not pushed yet's page; paused, it offers only a New review", async () => {
  const pr = { ...local, kind: "pr", repo: "acme/api", number: 7, headSha: "c0ffee", ownPr: true };
  const { slot } = await renderWorkspace({ checkFeature: () => ({ ...nothing, state: "ahead", aheadFiles: 3 }) }, pr);
  const text = "3 files on MaxBook aren’t on GitHub yet.";
  await slot.findByText(text);
  // The navigator's row says how many, as the notice does.
  expect(slot.getByRole("button", { name: "Not pushed yet · 3 files" })).toBeTruthy();
  expect(notice(slot, text).querySelector("svg")?.getAttribute("data-icon")).toBe("FileDiff");
  expect(within(notice(slot, text)).getByRole("button", { name: "Review them" })).toBeTruthy();
  slot.lifecycle.unmount();
  cleanup();
  // With your comments on lines only in the folder, it says how many; Review them opens Not pushed yet's page.
  const comments = [{ file: "src/a.ts", line: 1, side: "LOCAL", body: "One." }, { file: "src/a.ts", line: 2, side: "LOCAL", body: "Two." }, { file: "src/a.ts", line: 1, side: "RIGHT", body: "On GitHub." }];
  const getNotPushed = vi.fn(async () => ({ state: "none", message: "Nothing waiting." }));
  const withComments = await renderWorkspace({ checkFeature: () => ({ ...nothing, state: "ahead", aheadFiles: 3 }), getNotPushed,
    getDraft: () => ({ draft: { targetKey: KEY, verdict: "COMMENT", body: "", comments }, stale: [] }) }, pr);
  const said = "3 files on MaxBook aren’t on GitHub yet, with 2 of your comments.";
  await withComments.slot.findByText(said);
  fireEvent.click(within(notice(withComments.slot, said)).getByRole("button", { name: "Review them" }));
  expect(within(await withComments.slot.findByRole("region", { name: "Not pushed yet" })).getByText("Nothing waiting.")).toBeTruthy();
  expect(getNotPushed).toHaveBeenCalledWith({ targetKey: KEY });
  // There already, it says so without the button.
  expect(within(notice(withComments.slot, said)).queryByRole("button", { name: "Review them" })).toBeNull();
  withComments.slot.lifecycle.unmount();
  cleanup();
  const paused = await renderWorkspace({ checkFeature: () => ({ ...nothing, state: "paused", branch: "bb/fix-docs-thr_cd34" }) }, pr);
  const shown = await paused.slot.findByRole("status", { name: "Review paused" });
  expect(within(shown).getByRole("button", { name: "New review for it" })).toBeTruthy();
  expect(within(shown).queryByRole("button", { name: "Follow it instead" })).toBeNull();
  paused.slot.lifecycle.unmount();
});

test("while the page shows a local review, its branch's PR is looked for every 30 seconds; not on a PR's review, nor while hidden", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const checkPr = vi.fn(() => ({ ok: true }));
    const { slot } = await renderWorkspace({ checkFeature: () => nothing, checkPr });
    expect(checkPr).not.toHaveBeenCalled();
    vi.advanceTimersByTime(30_000);
    expect(checkPr).toHaveBeenCalledWith({ targetKey: KEY });
    const hidden = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    vi.advanceTimersByTime(30_000);
    expect(checkPr).toHaveBeenCalledTimes(1);
    hidden.mockRestore();
    slot.lifecycle.unmount();
    cleanup();

    const onPr = vi.fn(() => ({ ok: true }));
    const pr = await renderWorkspace({ checkFeature: () => nothing, checkPr: onPr }, { ...local, kind: "pr", repo: "acme/api", number: 7 });
    vi.advanceTimersByTime(60_000);
    expect(onPr).not.toHaveBeenCalled();
    pr.slot.lifecycle.unmount();
  } finally {
    vi.useRealTimers();
  }
});

test("Diff options' Base shows a folder's base and picks another, as bb review --base does", async () => {
  const { openDiffOptions } = await import("./review-bar.test-support");
  const featureBases = vi.fn(() => ({ candidates: [{ ref: "origin/main", ahead: 2, behind: 0 }, { ref: "main", ahead: 40, behind: 0 }] }));
  const setFeatureBase = vi.fn(() => ({ ok: true }));
  const { slot } = await renderWorkspace({ checkFeature: () => nothing, featureBases, setFeatureBase }, { ...local, feature: { ...feature, baseRef: "origin/main" } });
  openDiffOptions(slot);
  fireEvent.click(slot.getByRole("button", { name: /^Base/ }));
  const menu = await slot.findByRole("menu", { name: "Base" });
  expect(within(menu).getByRole("menuitemradio", { name: /Automatic/ }).getAttribute("aria-checked")).toBe("true");
  fireEvent.click(await within(menu).findByRole("menuitemradio", { name: /^main/ }));
  await waitFor(() => expect(setFeatureBase).toHaveBeenCalledWith({ targetKey: KEY, base: "main" }));
  slot.lifecycle.unmount();
});

test("a folder's Overview names its base, with the commits the last read counted, and opens the Base list; a base that's gone shows a warning with Choose base…", async () => {
  const featureBases = vi.fn(() => ({ candidates: [{ ref: "origin/main", ahead: 6, behind: 0 }] }));
  const setFeatureBase = vi.fn(() => ({ ok: true }));
  const notice = "origin/feat/parent is gone from the folder, merged or deleted, so the diff is against abababa.";
  const { slot } = await renderWorkspace({ checkFeature: () => nothing, featureBases, setFeatureBase },
    { ...local, feature: { ...feature, baseRef: "origin/main", baseFrom: "automatic", baseCommits: 6, baseNotice: notice } }, {}, "overview");
  const chip = await slot.findByRole("button", { name: "Diff base: origin/main · 6 commits, automatic. Choose another" });
  expect(chip.textContent).toBe("vsorigin/main · 6 commits · automatic");
  // No git for it: the page asked for no base until the list opened.
  expect(featureBases).not.toHaveBeenCalled();
  const strip = within(slot.getByText(notice).closest("[role=status]") as HTMLElement);
  fireEvent.click(strip.getByRole("button", { name: "Choose base…" }));
  const menu = await slot.findByRole("menu", { name: "Base" });
  expect(within(menu).queryByRole("button", { name: "Back to Diff options" })).toBeNull();
  fireEvent.click(await within(menu).findByRole("menuitemradio", { name: /^origin\/main/ }));
  await waitFor(() => expect(setFeatureBase).toHaveBeenCalledWith({ targetKey: KEY, base: "origin/main" }));
  slot.lifecycle.unmount();
});

test("a PR's review has no Base in Diff options: its diff is against the PR's base", async () => {
  const { openDiffOptions } = await import("./review-bar.test-support");
  const { slot } = await renderWorkspace({ checkFeature: () => nothing }, { ...local, kind: "pr", repo: "acme/api", number: 7, base: "main" });
  openDiffOptions(slot);
  expect(slot.queryByRole("button", { name: /^Base/ })).toBeNull();
  slot.lifecycle.unmount();
});

test("with its base gone, the chip names what the diff is really against, as the warning does, not the gone branch", async () => {
  const LAST = "ab".repeat(20);
  const notice = "origin/feat/parent is gone from the folder, merged or deleted, so the diff is against abababa.";
  const { slot } = await renderWorkspace({ checkFeature: () => nothing },
    { ...local, feature: { ...feature, baseRef: "origin/feat/parent", baseFrom: "automatic", baseCommits: 1, baseNotice: notice, baseUsed: LAST, mergeBaseRef: LAST } }, {}, "overview");
  const chip = await slot.findByRole("button", { name: "Diff base: abababa · 1 commit, automatic. Choose another" });
  expect(chip.textContent).not.toContain("origin/feat/parent");
  // Nor does the header's range beside it: it names the same commit.
  expect(slot.queryByText("origin/feat/parent")).toBeNull();
  expect(slot.getByText("snooze-checks into abababa")).toBeTruthy();
  slot.lifecycle.unmount();
});
