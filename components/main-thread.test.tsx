// @vitest-environment jsdom
// The main thread: Main thread ↗ in BB's title bar and a phone's dock, which goes to it, and its tab in BB's side panel
// beside the diff, showing the thread that writes the code with BB's chat, which thread and machine it is, Change main
// thread and Go to thread; and Send now on a comment's card.
import { findReviewAction } from "./review-bar.test-support";
import { afterEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { toast } from "sonner";
import { defaultPreferences } from "../src/preferences";
import { patchReviewState } from "../lib/panel-state";
import { updateComments } from "./comments/store";
import type { ReviewLinks } from "../lib/review-links";
import { panelTabCalls, renderPanelTab } from "./panel-tabs.test-support";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() }, Toaster: () => null }));
vi.mock("@pierre/diffs/react", () => ({ FileDiff: () => <div data-testid="filediff" /> }));

const restores: (() => void)[] = [];
afterEach(() => { cleanup(); localStorage.clear(); sessionStorage.clear(); vi.clearAllMocks(); restores.splice(0).forEach((restore) => restore()); });

/** Every ResizeObserver reports this size, and media queries answer for a screen this size. */
function fakeSize(width: number, height: number) {
  const original = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor(private notify: ResizeObserverCallback) {}
    observe(target: Element) { this.notify([{ target, contentRect: { width, height } } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver); }
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  const matchMedia = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => {
    const max = query.match(/max-(width|height): (\d+)px/);
    const matches = !!max && (max[1] === "width" ? width : height) <= Number(max[2]);
    return { matches, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false } as MediaQueryList;
  });
  const root = document.documentElement;
  Object.defineProperty(root, "clientWidth", { configurable: true, value: width });
  Object.defineProperty(root, "clientHeight", { configurable: true, value: height });
  restores.push(() => { globalThis.ResizeObserver = original; matchMedia.mockRestore(); delete (root as { clientWidth?: number }).clientWidth; delete (root as { clientHeight?: number }).clientHeight; });
}

const patch = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+aa\n";
const guide = { title: "Guide", intent: "Snoozes checks.", unplacedFiles: [] as string[], sections: [{ id: "c1", title: "Snooze", overview: "Waits.", diffs: [{ file: "src/a.ts", summary: "Waits a day." }] }] };
/** A folder's review of acme/api at feat/snooze, on MaxBook, its main thread `coder`. */
const folderReview = {
  targetKey: "br-1", kind: "ref", status: "ready", createdAt: 1, title: "Build snooze", gitRef: "feat/snooze", projectId: "p1",
  feature: { environmentId: "env1", hostId: "h1", machine: "MaxBook", path: "/Users/me/src/api", branch: "feat/snooze", baseRef: "main", repo: "acme/api" },
  mainThread: { threadId: "coder", environmentId: "env1", origin: "adopted", since: 1 }, sourceThreadId: "coder",
  place: { repo: "acme/api", machine: "MaxBook", path: "/Users/me/src/api" },
};
const MAIN = { thread: { threadId: "coder", title: "Build snooze", state: "open", machine: "MaxBook" } };

function handlers(review: Record<string, unknown>, rpc: Record<string, unknown> = {}) {
  return {
    setReviewPresence: () => ({ ok: true }),
    getReviewBundle: () => ({ review, guide: structuredClone(guide), patch, revision: "r1" }),
    getChecks: () => ({ bucket: "none", checks: [] }),
    getPreferences: () => ({ preferences: defaultPreferences, revision: 0 }),
    getFileViews: () => ({ views: [] }),
    checkFeature: () => ({ state: "current", alsoActive: [], hidden: [], flagged: [] }),
    checkForUpdates: () => ({ hasNewCommits: false }),
    getDraft: () => ({ draft: { targetKey: review.targetKey, verdict: "COMMENT", body: "", comments: [{ file: "src/a.ts", line: 1, side: "RIGHT", body: "Here." }] }, stale: [] }),
    getReviewerNotes: () => ({ body: "", revision: 0 }),
    getConversation: () => ({ threadId: null, legacy: [], defaults: null }),
    getSourceThread: () => MAIN,
    markSeen: () => ({ ok: true }),
    ...rpc,
  };
}

/** The review's page at `width` × `height`, and BB's title bar, as the host renders it apart from the page. */
async function renderReview(review: Record<string, unknown>, size: [number, number], rpc: Record<string, unknown> = {}) {
  fakeSize(...size);
  patchReviewState(review.targetKey as string, { activeId: "c1" });
  const app = await loadPluginApp(() => import("../app"));
  const registration = app.navPanels[0]!;
  const options = { rpc: handlers(review, rpc) as any, sidebarThreads: { threads: [{ id: "coder", displayTitle: "Build snooze", status: "active" }] } as any };
  const page = renderSlot(registration, { subPath: review.targetKey as string }, options);
  await page.findByTestId("filediff");
  return { app, bar: page, page, options };
}

test("The review bar shows the main thread beside the diff, and ⋯ goes to it in BB's side panel: its own chat, which can't widen its permissions, named with its machine", async () => {
  const getSourceThread = vi.fn(() => MAIN);
  const { app, bar, page, options } = await renderReview(folderReview, [1440, 1000], { getSourceThread });
  // Main thread ↗ is the switch from reviewing to doing.
  fireEvent.click(await findReviewAction(page, "Go to main thread ↗"));
  expect(bar.inspection.navigateCalls).toEqual([{ method: "toThread", threadId: "coder" }]);
  // Show beside review opens BB's Main thread tab.
  const beside = bar.getByRole("button", { name: "Main thread" });
  expect(beside.getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(beside);
  expect(panelTabCalls(page)).toEqual(["openTab:main"]);
  const slot = renderPanelTab(app, "main", "br-1", options);
  const tab = await slot.findByRole("region", { name: "Main thread" });
  // Its header names the review it's for, as BB's title bar may be another pane's.
  expect(within(tab).getByRole("heading", { level: 2 }).textContent).toBe("Main thread · api:feat/snooze");
  const chat = await within(tab).findByTestId("bb-thread-chat");
  expect(chat.dataset).toMatchObject({ threadId: "coder", variant: "compact", permissionPolicy: "inherit" });
  // Which thread, on which machine, and that it's working now, so a Send waits.
  expect(within(tab).getByText("MaxBook")).toBeTruthy();
  expect(within(tab).getByText(/Working: a Send waits for its turn/)).toBeTruthy();
  expect(getSourceThread).toHaveBeenCalledWith({ targetKey: "br-1" });
  await waitFor(() => expect(beside.getAttribute("aria-pressed")).toBe("true"));
  fireEvent.click(within(tab).getByRole("button", { name: "Main thread" }));
  expect(slot.inspection.navigateCalls).toEqual([{ method: "toThread", threadId: "coder" }]);
  slot.lifecycle.unmount();
  bar.lifecycle.unmount();
  page.lifecycle.unmount();
});

test("on a phone, the dock's Main thread opens its tab, which BB's panel draws over the page, and ⋯ goes to the main thread", async () => {
  const { app, page, bar, options } = await renderReview(folderReview, [390, 844]);
  const dock = within(page.getByRole("group", { name: "Review commands" }));
  fireEvent.click(dock.getByRole("button", { name: "Main thread" }));
  expect(panelTabCalls(page)).toEqual(["openTab:main"]);
  // The tab's thread line stays one row at 390px: its name cut at its end, the actions never wrapping under it.
  const slot = renderPanelTab(app, "main", "br-1", options);
  const tab = await slot.findByRole("region", { name: "Main thread" });
  await within(tab).findByRole("button", { name: "Main thread options" });
  const line = tab.querySelector<HTMLElement>("[data-thread-line]")!;
  expect(line.className.split(" ")).not.toContain("flex-wrap");
  expect(within(line).getByText("Build snooze").closest(".truncate")).toBeTruthy();
  slot.lifecycle.unmount();
  fireEvent.click(await findReviewAction(page, "Go to main thread ↗"));
  expect(page.inspection.navigateCalls).toEqual([{ method: "toThread", threadId: "coder" }]);
  page.lifecycle.unmount();
  bar.lifecycle.unmount();
});

test("a review with no main thread keeps its Main thread tab, which is the picker, and ⋯ offers Choose main thread; with Send to thread off there's none", async () => {
  const { app, page, bar } = await renderReview({ ...folderReview, mainThread: null, sourceThreadId: null }, [1440, 1000]);
  await bar.findByRole("button", { name: "Agent" });
  expect(bar.queryByRole("button", { name: "Go to main thread" })).toBeNull();
  fireEvent.click(bar.getByRole("button", { name: "Main thread" }));
  expect(panelTabCalls(page)).toEqual(["openTab:main"]);
  fireEvent.click(await findReviewAction(page, "Choose main thread…"));
  expect(panelTabCalls(page)).toEqual(["openTab:main", "openTab:main"]);
  const visible = (subPath: string) => {
    const tab = app.tabs.find((registration) => registration.id === "main")!;
    const probe = renderSlot({ component: () => <p>{String(tab.useVisible!({ subPath } as never))}</p> }, {}, {});
    const text = probe.container.textContent;
    probe.lifecycle.unmount();
    return text;
  };
  expect(visible("br-1")).toBe("true");
  page.lifecycle.unmount();
  bar.lifecycle.unmount();
  const off = await renderReview(folderReview, [390, 844], { getPreferences: () => ({ preferences: { ...defaultPreferences, knobs: { ...defaultPreferences.knobs, sendToThread: false } }, revision: 0 }) });
  const dock = within(off.page.getByRole("group", { name: "Review commands" }));
  await waitFor(() => expect(dock.queryByRole("button", { name: "Main thread" })).toBeNull());
  expect(dock.queryByRole("button", { name: "Go to main thread" })).toBeNull();
  off.page.lifecycle.unmount();
  off.bar.lifecycle.unmount();
});

/** The tab on its own, in a workspace showing `review`, with BB's thread list `threads`. */
async function renderTab(review: Record<string, unknown>, rpc: Record<string, unknown>, threads: unknown[] = []) {
  fakeSize(1440, 1000);
  const { WorkspaceProvider } = await import("../lib/workspace-context");
  const { testWorkspace } = await import("./draft-tray.test-support");
  const { MainThreadPanel } = await import("./MainThreadPanel");
  const main = (review as { mainThread?: unknown }).mainThread ? { threadId: "coder", title: "Build snooze", machine: "MaxBook" } : null;
  const api = testWorkspace(review.targetKey as string, { review: review as any, mainThread: main, panel: { view: null, open: opened, toggle: () => {}, close: () => {} } });
  const component = () => <WorkspaceProvider api={api}><MainThreadPanel active /></WorkspaceProvider>;
  return renderSlot({ component }, {}, { rpc: rpc as any, sidebarThreads: { threads } as any });
}
/** What the tab asked the review's panel to open. */
const opened = vi.fn();
/** A thread as searchThreads gives it. */
const found = (id: string, title: string, over: Record<string, unknown> = {}) => ({ id, title, project: "api", projectId: "p1", folder: "~/src/api", machine: "MaxBook", status: "idle", archived: false, linked: null, here: false, ...over });
const listed = (id: string, displayTitle: string, over: Record<string, unknown> = {}) => ({ id, displayTitle, projectId: "p1", status: "idle", isHidden: false, isArchived: false, environment: { id: "env1" }, ...over });

test("Change main thread is the one picker: the review's own threads first, then its folder's, then its project's, each with its machine and Working now; the one you choose gets your Sends", async () => {
  const setMainThread = vi.fn(async () => ({ ok: true }));
  const getSourceThread = vi.fn(() => MAIN);
  const near = [found("coder", "Build snooze", { linked: "main", here: true }), found("before", "First try", { linked: "before", projectId: "p2", project: "web", machine: null }),
    found("docs", "Fix the docs", { status: "active", here: true }), found("other", "Elsewhere")];
  const searchThreads = vi.fn(async ({ groups }: { groups: string[] }) => ({ threads: near, groups: {
    near, ...groups.includes("others") ? { others: [found("web", "Web work", { projectId: "p2", project: "web" })] } : {},
    ...groups.includes("archived") ? { archived: [found("old", "Old work", { archived: true, projectId: "p2", project: "web" })] } : {},
  } }));
  const slot = await renderTab(folderReview, { getSourceThread, setMainThread, searchThreads }, [listed("coder", "Build snooze")]);
  fireEvent.click(await slot.findByRole("button", { name: "Change main thread" }));
  const menu = within(await slot.findByRole("menu", { name: "Change main thread" }));
  await menu.findByRole("menuitemradio", { name: /Fix the docs/ });
  const groups = menu.getAllByRole("group").map((group) => [group.getAttribute("aria-label"), within(group).getAllByRole("menuitemradio").map((item) => item.textContent)]);
  expect(groups).toEqual([
    ["This review’s threads", ["Build snoozeMaxBook", "First tryBefore · web"]],
    ["In this folder", ["Fix the docsMaxBook · Working now"]],
    ["In this project", ["ElsewhereMaxBook"]],
  ]);
  expect(menu.getByRole("menuitemradio", { name: /^Build snooze/ }).getAttribute("aria-checked")).toBe("true");
  expect(searchThreads).toHaveBeenCalledWith({ query: "", targetKey: "br-1", groups: ["near"] });
  // Other projects and Archived ask again, in the same one call as the rest.
  fireEvent.click(menu.getByRole("menuitem", { name: "Other projects" }));
  expect(await menu.findByRole("menuitemradio", { name: /Web work/ })).toBeTruthy();
  fireEvent.click(menu.getByRole("menuitem", { name: "Archived" }));
  expect((await menu.findByRole("menuitemradio", { name: /Old work/ })).textContent).toBe("Old workMaxBook · web · Archived");
  expect(searchThreads).toHaveBeenLastCalledWith({ query: "", targetKey: "br-1", groups: ["near", "others", "archived"] });
  expect(searchThreads).toHaveBeenCalledTimes(3);
  // From the search box, ↓ goes into the list.
  const search = slot.getByRole("searchbox", { name: "Search threads" });
  fireEvent.keyDown(search, { key: "ArrowDown" });
  expect(document.activeElement?.textContent).toBe("Build snoozeMaxBook");
  fireEvent.click(menu.getByRole("menuitemradio", { name: /Fix the docs/ }));
  await waitFor(() => expect(setMainThread).toHaveBeenCalledWith({ targetKey: "br-1", threadId: "docs" }));
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Your Sends go to Fix the docs now."));
  await waitFor(() => expect(getSourceThread).toHaveBeenCalledTimes(2));
  slot.lifecycle.unmount();
});

test("the picker searches as you type, keeping the last results while the next load", async () => {
  let answer: (() => void) | null = null;
  const searchThreads = vi.fn(async ({ query }: { query: string }) => {
    if (query) await new Promise<void>((resolve) => { answer = resolve; });
    const threads = query ? [found("docs", "Fix the docs")] : [found("other", "Elsewhere")];
    return { threads, groups: { near: threads } };
  });
  const slot = await renderTab({ ...folderReview, mainThread: null }, { searchThreads });
  expect(await slot.findByRole("menuitemradio", { name: /Elsewhere/ })).toBeTruthy();
  fireEvent.change(slot.getByRole("searchbox", { name: "Search threads" }), { target: { value: "docs" } });
  await waitFor(() => expect(searchThreads).toHaveBeenLastCalledWith({ query: "docs", targetKey: "br-1", groups: ["near"] }), { timeout: 2000 });
  // Still the last results, marked busy, not "Finding threads…".
  expect(slot.getByRole("menuitemradio", { name: /Elsewhere/ })).toBeTruthy();
  expect(slot.queryByText("Finding threads…")).toBeNull();
  expect(slot.getByRole("menu", { name: "Choose main thread" }).getAttribute("aria-busy")).toBe("true");
  answer!();
  expect(await slot.findByRole("menuitemradio", { name: /Fix the docs/ })).toBeTruthy();
  slot.lifecycle.unmount();
});

test("Finish review's Change main thread opens the tab with its Change thread menu open, once", async () => {
  const { askChangeThread } = await import("../lib/main-thread");
  askChangeThread("br-1");
  const slot = await renderTab(folderReview, { getSourceThread: () => MAIN }, [listed("coder", "Build snooze")]);
  expect(await slot.findByRole("menu", { name: "Change main thread" })).toBeTruthy();
  expect(slot.getByRole("button", { name: "Change main thread" }).textContent).toBe("Change thread");
  slot.lifecycle.unmount();
  const again = await renderTab(folderReview, { getSourceThread: () => MAIN }, [listed("coder", "Build snooze")]);
  await again.findByRole("button", { name: "Change main thread" });
  expect(again.queryByRole("menu")).toBeNull();
  again.lifecycle.unmount();
});

test("Change main thread's menu, opened by Finish review, stays open as BB focuses the chat box, until a click outside it", async () => {
  const { askChangeThread } = await import("../lib/main-thread");
  askChangeThread("br-1");
  const slot = await renderTab(folderReview, { getSourceThread: () => MAIN }, [listed("coder", "Build snooze")]);
  await slot.findByRole("menu", { name: "Change main thread" });
  // BB's chat box, which the harness doesn't have.
  const chatBox = document.body.appendChild(document.createElement("textarea"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  chatBox.focus();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(slot.queryByRole("menu", { name: "Change main thread" })).toBeTruthy();
  fireEvent.pointerDown(chatBox);
  await waitFor(() => expect(slot.queryByRole("menu", { name: "Change main thread" })).toBeNull());
  // Opened by a click, focus leaving closes it, as any menu.
  fireEvent.click(slot.getByRole("button", { name: "Change main thread" }));
  await slot.findByRole("menu", { name: "Change main thread" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  chatBox.focus();
  await waitFor(() => expect(slot.queryByRole("menu", { name: "Change main thread" })).toBeNull());
  chatBox.remove();
  slot.lifecycle.unmount();
});

test("an ask of the Main thread tab that BB doesn't open goes, rather than open the menu unasked later", async () => {
  const { askChangeThread } = await import("../lib/main-thread");
  const { bar, page } = await renderReview(folderReview, [1440, 1000]);
  askChangeThread("br-1");
  // The harness's panel declines, as BB does where it doesn't list the tab.
  fireEvent.click(await bar.findByRole("button", { name: "Main thread" }));
  expect(toast.error).toHaveBeenCalledWith("The main thread isn’t available here.");
  page.lifecycle.unmount();
  bar.lifecycle.unmount();
  const slot = await renderTab(folderReview, { getSourceThread: () => MAIN }, [listed("coder", "Build snooze")]);
  await slot.findByRole("button", { name: "Change main thread" });
  expect(slot.queryByRole("menu")).toBeNull();
  slot.lifecycle.unmount();
});

const PLAN = { brief: "Work on this review’s changes: read what’s changed so far.", where: "in ~/src/api", hostId: "h1", machine: "MaxBook", chooseMachine: false,
  agent: { providerId: "codex", model: "gpt-6", reasoningLevel: "low" }, openComments: 2, letPush: false, theirs: null, old: null, problem: null };

test("with no main thread, the tab says so, New main thread… first: its form is seeded by the server, and starts the thread with what you chose", async () => {
  const setMainThread = vi.fn(async () => ({ ok: true, threadId: "new1" }));
  const setLetPush = vi.fn(async () => ({ ok: true }));
  const newThreadPlan = vi.fn(async () => PLAN);
  const slot = await renderTab({ ...folderReview, mainThread: null }, { setMainThread, setLetPush, newThreadPlan, searchThreads: async () => ({ threads: [found("docs", "Fix the docs", { here: true })], groups: { near: [found("docs", "Fix the docs", { here: true })] } }) });
  expect(await slot.findByText(/^No thread works on this yet\./)).toBeTruthy();
  const buttons = slot.getAllByRole("button").map((button) => button.textContent);
  // The button names the form it opens.
  expect(buttons[0]).toBe("New main thread…");
  expect(await slot.findByRole("menu", { name: "Choose main thread" })).toBeTruthy();
  fireEvent.click(slot.getByRole("button", { name: "New main thread…" }));
  const form = within(await slot.findByRole("dialog", { name: "New main thread" }));
  const brief = await form.findByRole("textbox", { name: "Brief" }) as HTMLTextAreaElement;
  expect(brief.value).toBe(PLAN.brief);
  expect(form.getByText("Starts in ~/src/api on MaxBook.")).toBeTruthy();
  expect(form.getByTestId("bb-provider-model-picker")).toBeTruthy();
  expect(form.queryByRole("combobox", { name: "Machine" })).toBeNull();
  fireEvent.change(brief, { target: { value: "Fix the retries." } });
  fireEvent.click(form.getByRole("checkbox", { name: "Include open comments (2)" }));
  fireEvent.click(form.getByRole("checkbox", { name: "Let it push when done" }));
  fireEvent.click(form.getByRole("button", { name: "Start thread" }));
  await waitFor(() => expect(setMainThread).toHaveBeenCalledWith({ targetKey: "br-1", fresh: true, brief: "Fix the retries.", letPush: true, withOpenComments: true }));
  // Kept as the review's only once the thread started.
  await waitFor(() => expect(setLetPush).toHaveBeenCalledWith({ targetKey: "br-1", letPush: true }));
  expect(setMainThread.mock.invocationCallOrder[0]).toBeLessThan(setLetPush.mock.invocationCallOrder[0]);
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Started a new main thread: your Sends go there now."));
  // Its chat shows in the tab.
  expect(opened).toHaveBeenCalledWith("main");
  expect(slot.queryByRole("dialog", { name: "New main thread" })).toBeNull();
  slot.lifecycle.unmount();
});

test("a main thread that's archived shows its conversation with no box to write in, and one deleted says what the next Send does", async () => {
  const archived = await renderTab(folderReview, { getSourceThread: () => ({ thread: { ...MAIN.thread, state: "archived" } }) });
  expect((await archived.findByTestId("bb-thread-chat")).dataset.variant).toBe("timeline");
  expect(archived.getByText(/This thread is archived\. Your next Send offers to unarchive it or start a fresh thread/)).toBeTruthy();
  archived.lifecycle.unmount();
  const gone = await renderTab(folderReview, { getSourceThread: () => ({ thread: { threadId: "coder", title: null, state: "gone" } }) });
  await waitFor(() => expect(gone.getByRole("status").textContent).toBe("The main thread was deleted. Your next Send starts a fresh thread, or choose another with Change thread."));
  expect(gone.queryByTestId("bb-thread-chat")).toBeNull();
  gone.lifecycle.unmount();
});

/** What Watch, on a Send's toast, opened beside the review. */
const watched = vi.fn();
/** A draft comment's card in Comments, its row opened, in a review whose main thread is `coder`, with `links`. */
async function renderCard(rpc: Record<string, unknown>, comment: Record<string, unknown> = {}, links: Partial<ReviewLinks> = {}, main: unknown = { threadId: "coder", title: "Build snooze", machine: "MaxBook" }) {
  fakeSize(1440, 1000);
  await loadPluginApp(() => import("../app"));
  const { DraftTray } = await import("./draft-tray.test-support");
  const { ReviewLinksContext } = await import("../lib/review-links");
  const draft = { targetKey: "k", verdict: "COMMENT", body: "", comments: [{ file: "src/a.ts", line: 2, side: "RIGHT", body: "Rename this.", ...comment }] };
  updateComments("k", { expanded: "draft:src/a.ts:2:RIGHT" });
  const component = () => <ReviewLinksContext.Provider value={{ status: { posts: false, own: true }, editor: null, ...links }}>
    <DraftTray targetKey="k" activeChapterId="c1" activeFiles={["src/a.ts"]} reviewRevision="r1" isLocal review={{ targetKey: "k", kind: "ref", sourceThreadId: "coder", mainThread: { threadId: "coder", environmentId: null, origin: "adopted", since: 1 } } as any} workspace={{ mainThread: main as any, panel: { view: null, open: watched, toggle: () => {}, close: () => {} } }} />
  </ReviewLinksContext.Provider>;
  const slot = renderSlot({ component }, {}, { rpc: { setReviewPresence: () => ({ ok: true }), getReviewerNotes: () => ({ body: "", revision: 0 }), getDraft: () => ({ draft, stale: [], discussions: [] }), getSourceThread: () => MAIN, ...rpc } as any });
  await slot.findByText("Draft saved");
  return within(await slot.findByRole("article", { name: "Draft comment on src/a.ts:2" }));
}

test("Send now on a comment's card sends it alone, and says when the main thread is busy and gets it after its turn", async () => {
  const sendNow = vi.fn(async () => ({ ok: true, sent: { id: "c7", sendN: 2, threadId: "coder", title: "Build snooze", delivery: "queued" } }));
  const card = await renderCard({ sendNow });
  fireEvent.click(card.getByRole("button", { name: "Send now to Build snooze (main thread) on MaxBook" }));
  await waitFor(() => expect(sendNow).toHaveBeenCalledWith({ targetKey: "k", comment: { file: "src/a.ts", line: 2, side: "RIGHT" } }));
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Queued for Build snooze: it’s busy, and gets the comment when its turn ends.", expect.objectContaining({ action: expect.objectContaining({ label: "Watch" }) })));
  // Watch shows the thread beside the review, in BB's Main thread tab.
  (vi.mocked(toast.success).mock.calls.at(-1)![1] as unknown as { action: { onClick: () => void } }).action.onClick();
  expect(watched).toHaveBeenCalledWith("main");
});

test("Send now's warning shows on the card with its choices, and Send anyway sends it", async () => {
  const sendNow = vi.fn()
    .mockResolvedValueOnce({ ok: false, warning: "This is @alice’s PR, not yours. Your review on GitHub stays as it is.", offers: ["anyway"] })
    .mockResolvedValueOnce({ ok: true, sent: { id: "c7", sendN: 1, threadId: "coder", title: "Build snooze", delivery: "sent" } });
  const card = await renderCard({ sendNow });
  fireEvent.click(card.getByRole("button", { name: "Send now to Build snooze (main thread) on MaxBook" }));
  const alert = await card.findByRole("alert");
  expect(alert.textContent).toContain("This is @alice’s PR, not yours.");
  fireEvent.click(within(alert).getByRole("button", { name: "Send anyway" }));
  await waitFor(() => expect(sendNow).toHaveBeenLastCalledWith({ targetKey: "k", comment: { file: "src/a.ts", line: 2, side: "RIGHT" }, force: true }));
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Sent the comment to Build snooze.", expect.objectContaining({ action: expect.objectContaining({ label: "Watch" }) })));
  expect(card.queryByRole("alert")).toBeNull();
});

test("a sent comment says which Send carried it, to which thread, on its row, and its card offers no Send now until it changes", async () => {
  const card = await renderCard({}, { id: "c7", state: "sent", sendN: 2 }, {
    status: { posts: false, own: true, sends: [{ n: 2, at: Date.now() - 120_000, threadId: "coder", ids: ["c7"] }], sent: { at: 1, threadId: "coder", title: "Build snooze", comments: [] } },
  });
  expect(within(document.body).getByRole("button", { name: /^Sent to Build snooze · Send 2 · src\/a\.ts:2/ })).toBeTruthy();
  expect(card.queryByRole("button", { name: /^Send now/ })).toBeNull();
});

test("on someone else's PR with no folder, the form chooses the machine for a worktree at its head and warns; a refusal keeps the form", async () => {
  const setMainThread = vi.fn(async () => ({ ok: false, error: "MaxBook is offline." }));
  const pr = { ...folderReview, targetKey: "pr-12", kind: "pr", repo: "acme/api", number: 12, author: "dana", feature: undefined, mainThread: null };
  const slot = await renderTab(pr, { setMainThread, searchThreads: async () => ({ threads: [] }), listMachines: async () => ({ machines: [{ hostId: "h1", name: "MaxBook", connected: true, server: true }, { hostId: "h2", name: "Studio", connected: true, server: false }] }),
    newThreadPlan: async () => ({ ...PLAN, where: "in a new worktree at aaaaaaa on MaxBook", chooseMachine: true, theirs: "This is @dana’s PR, not yours. Your review on GitHub stays as it is." }) });
  fireEvent.click(await slot.findByRole("button", { name: "New main thread…" }));
  const form = within(await slot.findByRole("dialog", { name: "New main thread" }));
  expect(await form.findByText("Starts in a new worktree at aaaaaaa on MaxBook.")).toBeTruthy();
  expect(form.getByText(/This is @dana’s PR, not yours\. .* A push puts commits on their branch\./)).toBeTruthy();
  const machine = await form.findByRole("combobox", { name: "Machine" });
  await waitFor(() => expect(within(machine).getAllByRole("option").map((option) => option.textContent)).toEqual(["MaxBook", "Studio"]));
  fireEvent.change(machine, { target: { value: "h2" } });
  fireEvent.click(form.getByRole("button", { name: "Start thread" }));
  await waitFor(() => expect(setMainThread).toHaveBeenCalledWith({ targetKey: "pr-12", fresh: true, brief: PLAN.brief, machine: "h2" }));
  expect((await form.findByRole("alert")).textContent).toBe("MaxBook is offline.");
  expect(slot.getByRole("dialog", { name: "New main thread" })).toBeTruthy();
  slot.lifecycle.unmount();
});

test("the main thread's ⋯: New implementation agent hands over, or forks; Send a message asks first on someone else's PR; Earlier threads go to each; Detach asks", async () => {
  const setMainThread = vi.fn(async () => ({ ok: true, threadId: "new1" }));
  const sendMessage = vi.fn()
    .mockResolvedValueOnce({ ok: false, warning: "This is @dana’s PR, not yours.", offers: ["anyway"] })
    .mockResolvedValueOnce({ ok: true, delivery: "sent", threadId: "coder", title: "Build snooze" });
  const detachMainThread = vi.fn(async () => ({ ok: true }));
  const mainThreadInfo = vi.fn(async () => ({ review: "br-1", mainThreadId: "coder", title: "Build snooze", state: "open", machine: "MaxBook", folder: "~/src/api", setBy: "picker",
    implementers: [{ threadId: "first", title: "First try", until: Date.UTC(2026, 10, 3, 12) }], openSends: [], waitsOnThreadId: null }));
  const slot = await renderTab(folderReview, { getSourceThread: () => MAIN, setMainThread, sendMessage, detachMainThread, mainThreadInfo, newThreadPlan: async () => ({ ...PLAN, old: { threadId: "coder", title: "Build snooze" } }) }, [listed("coder", "Build snooze")]);
  const menu = async () => {
    fireEvent.click(await slot.findByRole("button", { name: "Main thread options" }));
    return within(await slot.findByRole("menu", { name: "Main thread options" }));
  };
  // Earlier threads, with when each stopped, and ↗.
  let options = await menu();
  fireEvent.click(await options.findByRole("menuitem", { name: "Earlier threads (1)" }));
  fireEvent.click(options.getByRole("menuitem", { name: /First try/ }));
  expect(slot.inspection.navigateCalls).toEqual([{ method: "toThread", threadId: "first" }]);
  // New implementation agent: the old thread named, fresh by default, Fork as an option.
  options = await menu();
  fireEvent.click(options.getByRole("menuitem", { name: "New implementation agent…" }));
  const form = within(await slot.findByRole("dialog", { name: "New implementation agent" }));
  expect((await form.findByText(/^Takes over from/)).textContent).toBe("Takes over from Build snooze, with the comments out with it. That thread stays as it is.");
  fireEvent.click(form.getByRole("checkbox", { name: /^Fork it instead/ }));
  expect(form.queryByTestId("bb-provider-model-picker")).toBeNull();
  fireEvent.click(form.getByRole("button", { name: "Fork thread" }));
  await waitFor(() => expect(setMainThread).toHaveBeenCalledWith({ targetKey: "br-1", fresh: true, brief: PLAN.brief, fork: true }));
  // Send a message: someone else's PR asks first.
  options = await menu();
  fireEvent.click(options.getByRole("menuitem", { name: "Send a message…" }));
  const message = within(await slot.findByRole("dialog", { name: "Send a message" }));
  fireEvent.change(message.getByRole("textbox", { name: "Message" }), { target: { value: "Rebase first." } });
  fireEvent.click(message.getByRole("button", { name: "Send" }));
  fireEvent.click(await message.findByRole("button", { name: "Send anyway" }));
  await waitFor(() => expect(sendMessage).toHaveBeenLastCalledWith({ targetKey: "br-1", text: "Rebase first.", force: true }));
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Sent your message to Build snooze."));
  // Detach asks, then detaches.
  options = await menu();
  fireEvent.click(options.getByRole("menuitem", { name: "Detach…" }));
  const confirm = within(await slot.findByRole("dialog", { name: "Detach the main thread?" }));
  fireEvent.click(confirm.getByRole("button", { name: "Detach" }));
  await waitFor(() => expect(detachMainThread).toHaveBeenCalledWith({ targetKey: "br-1" }));
  slot.lifecycle.unmount();
});

test("with no main thread, a card's Send now… opens the Main thread tab, the picker, rather than send anywhere unchosen", async () => {
  const sendNow = vi.fn();
  const card = await renderCard({ sendNow }, {}, {}, null);
  fireEvent.click(card.getByRole("button", { name: "Send now…" }));
  expect(watched).toHaveBeenCalledWith("main");
  expect(sendNow).not.toHaveBeenCalled();
});
