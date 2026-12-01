// @vitest-environment jsdom
import { findReviewAction, openReviewMenu } from "./review-bar.test-support";
import { afterEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { defaultPreferences } from "../src/preferences";
import { patchReviewState } from "../lib/panel-state";
import { keep } from "../lib/remount";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() }, Toaster: () => null }));
vi.mock("@pierre/diffs/react", () => ({ FileDiff: () => <div data-testid="filediff" /> }));
// Before pierre defines its own, which needs stylesheets jsdom lacks: a test draws a file's lines in its shadow root.
customElements.define("diffs-container", class extends HTMLElement {});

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
  restores.push(() => { globalThis.ResizeObserver = original; matchMedia.mockRestore(); });
}

const patch = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+aa\n";
const guide = { title: "Guide", intent: "Parses rows.", unplacedFiles: [] as string[], sections: [{ id: "c1", title: "Parsing", overview: "Reads rows.", diffs: [{ file: "src/a.ts", summary: "Reads a row." }] }] };

async function renderWorkspace() {
  // Opened in 0.5 on a bigger screen, on its chapter, with the review panel left open; or since, on its chapter.
  if (!localStorage.getItem("gr:panelstate")) localStorage.setItem("gr:panelstate", JSON.stringify({ perReview: { "pr-42": { activeId: "c1", activeTool: "draft", toolsOpen: true } } }));
  else patchReviewState("pr-42", { activeId: "c1" });
  const app = await loadPluginApp(() => import("../app"));
  const slot = renderSlot(app.navPanels[0]!, { subPath: "pr-42" }, { rpc: {
    setReviewPresence: () => ({ ok: true }),
    getReviewBundle: () => ({ review: { targetKey: "pr-42", kind: "pr", status: "ready", createdAt: 1, title: "Parse rows", headSha: "new" }, guide: structuredClone(guide), patch, revision: "r1" }),
    getChecks: () => ({ bucket: "none", checks: [] }),
    getPreferences: () => ({ preferences: defaultPreferences, revision: 0 }),
    getFileViews: () => ({ views: [] }),
    checkRepoAccess: () => ({ accessible: true, repo: "acme/web", account: "me" }),
    checkForUpdates: () => ({ hasNewCommits: false }),
    getDraft: () => ({ draft: { targetKey: "pr-42", verdict: "COMMENT", body: "", comments: [] }, stale: [] }),
    getReviewerNotes: () => ({ body: "", revision: 0 }),
    getConversation: () => ({ threadId: null, legacy: [], defaults: null }),
    markSeen: () => ({ ok: true }),
  } as any });
  await slot.findByTestId("filediff");
  return slot;
}
type Slot = Awaited<ReturnType<typeof renderWorkspace>>;
const band = (slot: Slot) => slot.getByRole("navigation", { name: "Breadcrumb" }).closest<HTMLElement>("[class*='@container/band']")!;

test("on a phone there's no band: the dock holds the review's commands, and the chapters sheet Review settings", async () => {
  fakeSize(390, 844);
  const slot = await renderWorkspace();
  expect(slot.queryByRole("navigation", { name: "Breadcrumb" })).toBeNull();
  const dock = within(slot.getByRole("group", { name: "Review commands" }));
  for (const name of ["pr-42, Chapters: Chapter 1 of 1, Parsing, 0 of 1 files viewed", "Comments", "Agent", "Review actions"]) expect(dock.getByRole("button", { name })).toBeTruthy();
  fireEvent.click(dock.getByRole("button", { name: /^pr-42, Chapters:/ }));
  const sheet = within(slot.getByRole("dialog", { name: "Chapters" }));
  fireEvent.click(sheet.getByRole("button", { name: "Review actions" }));
  // Without a keyboard, no Keyboard shortcuts.
  expect(await slot.findByRole("button", { name: "Review settings…" })).toBeTruthy();
  expect(slot.queryByRole("button", { name: /^Keyboard shortcuts/ })).toBeNull();
  fireEvent.click(slot.getByRole("button", { name: "Review settings…" }));
  await waitFor(() => expect(slot.inspection.navigateCalls).toContainEqual({ method: "toPluginPanel", path: "review", options: { subPath: "settings/pr-42" } }));
  slot.lifecycle.unmount();
});

test("the phone dock's ⋯ keeps All reviews and goes to the list", async () => {
  fakeSize(390, 844);
  const slot = await renderWorkspace();
  const dock = within(slot.getByRole("group", { name: "Review commands" }));
  fireEvent.click(dock.getByRole("button", { name: "Review actions" }));
  fireEvent.click(await slot.findByRole("button", { name: "All reviews" }));
  await waitFor(() => expect(slot.inspection.navigateCalls).toContainEqual({ method: "toPluginPanel", path: "review" }));
  slot.lifecycle.unmount();
});

test("on a phone the chapters sheet's header holds Chapters | All files, and the files viewed share the progress's row", async () => {
  fakeSize(390, 844);
  const slot = await renderWorkspace();
  fireEvent.click(within(slot.getByRole("group", { name: "Review commands" })).getByRole("button", { name: /^pr-42, Chapters:/ }));
  const sheet = within(slot.getByRole("dialog", { name: "Chapters" }));
  const nav = within(sheet.getByRole("navigation", { name: "Chapters" }));
  expect(nav.queryByRole("button", { name: "All files" })).toBeNull();
  const progress = nav.getByRole("progressbar", { name: "Files viewed" }).parentElement!;
  expect(progress.textContent).toBe("0/1 files viewedNext unviewed");
  fireEvent.click(sheet.getByRole("button", { name: "All files" }));
  expect(await sheet.findByRole("list", { name: "All files" })).toBeTruthy();
  expect(sheet.getByRole("button", { name: "All files" }).getAttribute("aria-pressed")).toBe("true");
  slot.lifecycle.unmount();
});

test("as BB remounts the page, as a phone turns, the new one has the chapters open, Find's text and the focus; later, nothing opens by itself", async () => {
  fakeSize(390, 844);
  let slot = await renderWorkspace();
  fireEvent.click(within(slot.getByRole("group", { name: "Review commands" })).getByRole("button", { name: /^pr-42, Chapters:/ }));
  const find = slot.getByRole("dialog", { name: "Chapters" }).querySelector<HTMLInputElement>("[data-find-box]")!;
  find.focus();
  fireEvent.change(find, { target: { value: "rows" } });
  slot.lifecycle.unmount();
  slot = await renderWorkspace();
  const sheet = await slot.findByRole("dialog", { name: "Chapters" });
  const again = sheet.querySelector<HTMLInputElement>("[data-find-box]")!;
  expect(again.value).toBe("rows");
  await waitFor(() => expect(document.activeElement).toBe(again));
  slot.lifecycle.unmount();
  // Opened again later, it opens as usual.
  const later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5000);
  restores.push(() => later.mockRestore());
  slot = await renderWorkspace();
  expect(slot.queryByRole("dialog", { name: "Chapters" })).toBeNull();
  slot.lifecycle.unmount();
});

test("under a phone's sheet the code is inert: a scroll of it keeps the line a remount goes back to, which it can't read there", async () => {
  fakeSize(390, 844);
  const slot = await renderWorkspace();
  const place = { file: "src/a.ts", index: "1,1", offset: 12 };
  keep("pr-42", { place });
  fireEvent.click(within(slot.getByRole("group", { name: "Review commands" })).getByRole("button", { name: /^pr-42, Chapters:/ }));
  const code = slot.getByRole("main", { name: /^Review\b/ });
  expect(code.hasAttribute("inert")).toBe(true);
  fireEvent.scroll(code.querySelector(":scope > .overflow-y-auto")!);
  await new Promise((done) => setTimeout(done, 250));
  expect(JSON.parse(sessionStorage.getItem("gr:remount")!)["pr-42"].place).toEqual(place);
  slot.lifecycle.unmount();
});

test("as BB remounts the page, the line put back stays the place while it's put back: what's at the top then isn't kept", async () => {
  fakeSize(390, 844);
  let slot = await renderWorkspace();
  const place = { file: "src/a.ts", index: "1,1", offset: 12 };
  keep("pr-42", { place });
  slot.lifecycle.unmount();
  slot = await renderWorkspace();
  const code = slot.getByRole("main", { name: /^Review\b/ }).querySelector<HTMLElement>(":scope > .overflow-y-auto")!;
  fireEvent.scroll(code);
  // Nor where the focus comes back in the code.
  code.appendChild(document.createElement("textarea")).focus();
  await new Promise((done) => setTimeout(done, 250));
  expect(JSON.parse(sessionStorage.getItem("gr:remount")!)["pr-42"].place).toEqual(place);
  slot.lifecycle.unmount();
});

/** The review remounted by BB, as a phone turns, with `place` carried and the code last saved scrolled to `top`: its code's box. */
async function remountAt(place: { file: string; index: string; offset: number }, top: number) {
  fakeSize(390, 844);
  const slot = await renderWorkspace();
  keep("pr-42", { place });
  patchReviewState("pr-42", { scrollTop: top });
  slot.lifecycle.unmount();
  const again = await renderWorkspace();
  return { slot: again, code: again.getByRole("main", { name: /^Review\b/ }).querySelector<HTMLElement>(":scope > .overflow-y-auto")! };
}

test("as BB remounts the page, a line not drawn yet, as in a large chapter, is looked for in its file, and gone to once it draws", async () => {
  const { slot, code } = await remountAt({ file: "src/a.ts", index: "1,1", offset: 12 }, 400);
  // Its file waits to draw 3000px down the code, not where the saved position is at this width.
  code.querySelector<HTMLElement>("[data-file='src/a.ts']")!.getBoundingClientRect = () => new DOMRect(0, 3000 - code.scrollTop, 390, 8000);
  await waitFor(() => expect(code.scrollTop).toBe(3000));
  // There it draws, the line 600px down it.
  const line = slot.getByTestId("filediff").appendChild(document.createElement("diffs-container")).attachShadow({ mode: "open" }).appendChild(document.createElement("div"));
  line.setAttribute("data-line", "1");
  line.setAttribute("data-line-index", "1,1");
  line.getBoundingClientRect = () => new DOMRect(0, 3600 - code.scrollTop, 390, 20);
  await waitFor(() => expect(code.scrollTop).toBe(3588));
  slot.lifecycle.unmount();
});

test("as BB remounts the page, a line whose file has gone from the chapter is looked for where the code was", async () => {
  const { slot, code } = await remountAt({ file: "src/gone.ts", index: "1,1", offset: 12 }, 400);
  await waitFor(() => expect(code.scrollTop).toBe(400));
  slot.lifecycle.unmount();
});

test("as BB remounts the page, a tap outside the code, as on the dock, ends putting the line back: the code stays where it goes, and that's the place", async () => {
  const { slot, code } = await remountAt({ file: "src/gone.ts", index: "1,1", offset: 12 }, 400);
  await waitFor(() => expect(code.scrollTop).toBe(400));
  fireEvent.pointerDown(within(slot.getByRole("group", { name: "Review commands" })).getByRole("button", { name: /^pr-42, Chapters:/ }));
  code.scrollTop = 120;
  fireEvent.scroll(code);
  await new Promise((done) => setTimeout(done, 250));
  expect(code.scrollTop).toBe(120);
  // What's at the top, which jsdom can't lay out.
  expect(JSON.parse(sessionStorage.getItem("gr:remount")!)["pr-42"].place).toBeNull();
  slot.lifecycle.unmount();
});

test("the code's scroll saved after its box has gone, as BB remounts the page, keeps the line the box had", async () => {
  fakeSize(390, 844);
  const slot = await renderWorkspace();
  const place = { file: "src/a.ts", index: "1,1", offset: 12 };
  keep("pr-42", { place });
  const code = slot.getByRole("main", { name: /^Review\b/ }).querySelector<HTMLElement>(":scope > .overflow-y-auto")!;
  fireEvent.scroll(code);
  Object.defineProperty(code, "isConnected", { configurable: true, get: () => false });
  await new Promise((done) => setTimeout(done, 250));
  expect(JSON.parse(sessionStorage.getItem("gr:remount")!)["pr-42"].place).toEqual(place);
  delete (code as { isConnected?: boolean }).isConnected;
  slot.lifecycle.unmount();
});

test("on a phone the diff's options are behind the chapters sheet's Diff options, without Split, which can't apply there", async () => {
  fakeSize(390, 844);
  const slot = await renderWorkspace();
  const main = within(slot.getByRole("main"));
  // The chapter's end marks it viewed.
  expect(main.queryByRole("button", { name: "Mark chapter viewed" })).toBeNull();
  expect(main.getByRole("button", { name: "Mark viewed and finish" })).toBeTruthy();
  fireEvent.click(slot.getByRole("button", { name: /^pr-42, Chapters:/ }));
  fireEvent.click(within(slot.getByRole("dialog", { name: "Chapters" })).getByRole("button", { name: "Diff options" }));
  const wrap = await slot.findByRole("switch", { name: "Wrap long lines" });
  expect(wrap.getAttribute("aria-checked")).toBe("true");
  expect(slot.getByRole("switch", { name: "Hide whitespace changes" }).getAttribute("aria-checked")).toBe("false");
  expect(slot.queryByRole("radiogroup", { name: "Layout" })).toBeNull();
  fireEvent.click(wrap);
  expect(wrap.getAttribute("aria-checked")).toBe("false");
  slot.lifecycle.unmount();
});

test("on a phone the chapters, Comments and the agent share one sheet above the dock, which never opens by itself", async () => {
  fakeSize(390, 844);
  const slot = await renderWorkspace();
  // The panel left open on a bigger screen doesn't open over the code.
  expect(slot.queryByRole("dialog")).toBeNull();
  const dock = within(slot.getByRole("group", { name: "Review commands" }));
  const chaptersTab = dock.getByRole("button", { name: /^pr-42, Chapters:/ });
  fireEvent.click(chaptersTab);
  // Not modal: the dock under it stays in reach, its tabs switching the sheet; the code behind it doesn't.
  const sheet = slot.getByRole("dialog", { name: "Chapters" });
  expect(sheet.hasAttribute("aria-modal")).toBe(false);
  expect(chaptersTab.getAttribute("aria-pressed")).toBe("true");
  expect(slot.getByRole("main", { hidden: true }).hasAttribute("inert")).toBe(true);
  fireEvent.click(dock.getByRole("button", { name: "Comments" }));
  expect(slot.queryByRole("dialog", { name: "Chapters" })).toBeNull();
  expect(slot.getByRole("dialog", { name: "Comments" })).toBeTruthy();
  expect(chaptersTab.getAttribute("aria-pressed")).toBe("false");
  // Its tab again closes it.
  fireEvent.click(dock.getByRole("button", { name: "Comments" }));
  expect(slot.queryByRole("dialog")).toBeNull();
  expect(slot.getByRole("main").hasAttribute("inert")).toBe(false);
  // A pick closes it.
  fireEvent.click(chaptersTab);
  fireEvent.click(within(slot.getByRole("dialog", { name: "Chapters" })).getByRole("button", { name: "Overview" }));
  expect(slot.queryByRole("dialog")).toBeNull();
  expect(dock.getByRole("button", { name: "pr-42, Chapters: Overview" })).toBeTruthy();
  slot.lifecycle.unmount();
});

test("a phone held sideways keeps the same commands in a 40px bar with compact touch targets", async () => {
  fakeSize(594, 338);
  const slot = await renderWorkspace();
  expect(band(slot).className.split(" ")).toContain("h-10");
  const commands = within(within(band(slot)).getByRole("group", { name: "Review commands" }));
  for (const button of commands.getAllByRole("button")) {
    expect(button.className.split(" ")).toContain("pointer-coarse:h-9");
    expect(button.className.split(" ")).toContain("pointer-coarse:after:-inset-1");
  }
  const crumbs = within(slot.getByRole("navigation", { name: "Breadcrumb" }));
  for (const name of ["All reviews", "pr-42"]) {
    expect(crumbs.getByRole("button", { name }).className).toContain("pointer-coarse:after:-inset-1");
  }
  expect(within(band(slot)).queryByRole("button", { name: "Diff options" })).toBeNull();
  // A short screen uses a drawer, whose contents realize after it opens.
  openReviewMenu(slot);
  fireEvent.click(await slot.findByRole("button", { name: "Diff options" }));
  expect(await slot.findByRole("switch", { name: "Wrap long lines" })).toBeTruthy();
  slot.lifecycle.unmount();
});
test("a wide screen's band links to All reviews and the Overview, then names the chapter before the commands", async () => {
  fakeSize(1600, 900);
  const slot = await renderWorkspace();
  const crumbs = within(slot.getByRole("navigation", { name: "Breadcrumb" }));
  expect(crumbs.getByRole("button", { name: "pr-42" })).toBeTruthy();
  expect(crumbs.getByText("Chapter 1 of 1: Parsing, 0 of 1 files viewed")).toBeTruthy();
  const controls = within(band(slot)).getAllByRole("button").map(b => b.getAttribute("aria-label"));
  // The docked chapters list has the toggle in its own head, so the bar starts with the breadcrumb links.
  expect(controls).toEqual(["All reviews", "pr-42", "Comments", "Agent", "Main thread", "Finish review: Comment, 0 comments", "Review actions"]);
  expect(slot.getByRole("navigation", { name: "Chapters" })).toBeTruthy();
  expect(slot.getByRole("button", { name: "Hide chapter overview" })).toBeTruthy();
  expect(slot.getByRole("complementary", { name: "Comments and Finish review" })).toBeTruthy();
  slot.lifecycle.unmount();
});
test("a phone held sideways opens on code: the chapter overview, the chapters and the saved panel hidden until shown", async () => {
  fakeSize(844, 390);
  const slot = await renderWorkspace();
  const main = within(slot.getByRole("main"));
  // Its label says the chapters are hidden, so it isn't also a pressed toggle.
  expect(slot.getByRole("button", { name: "Show chapters" }).hasAttribute("aria-pressed")).toBe(false);
  expect(within(main.getByRole("region", { name: "Parsing" })).queryByText("Reads rows.")).toBeNull();
  expect(slot.queryByRole("complementary", { name: "Comments and Finish review" })).toBeNull();
  fireEvent.click(slot.getByRole("button", { name: "Show chapters" }));
  expect(within(slot.getByRole("dialog", { name: "Chapters" })).getByRole("button", { name: "Hide chapters" })).toBeTruthy();
  fireEvent.keyDown(slot.getByRole("dialog", { name: "Chapters" }), { key: "Escape" });
  fireEvent.click(main.getByRole("button", { name: "Show chapter overview" }));
  expect(await within(main.getByRole("region", { name: "Parsing" })).findByText("Reads rows.")).toBeTruthy();
  slot.lifecycle.unmount();
  // Showing the overview sticks in this browser, even on a short screen.
  const again = await renderWorkspace();
  expect(again.getByRole("button", { name: "Hide chapter overview" })).toBeTruthy();
  again.lifecycle.unmount();
});

test("the chapters toggle sits beside Find in review, and takes the same spot in the band when the chapters aren't docked", async () => {
  fakeSize(1400, 900);
  const slot = await renderWorkspace();
  const chapters = slot.getByRole("navigation", { name: "Chapters" });
  const host = document.getElementById("gr-navigator-pr-42")!;
  expect(host.contains(chapters)).toBe(true);
  const toggle = within(host).getByRole("button", { name: "Hide chapters" });
  expect(toggle.closest("div")!.nextElementSibling).toBe(within(host).getByRole("search"));
  // One toggle: the bar doesn't repeat the docked list's.
  expect(within(band(slot)).queryByRole("button", { name: "Hide chapters" })).toBeNull();
  fireEvent.click(toggle);
  expect(slot.queryByRole("navigation", { name: "Chapters" })).toBeNull();
  const first = band(slot).querySelector("button")!;
  expect(first.getAttribute("aria-label")).toBe("Show chapters");
  expect(within(band(slot)).queryByRole("button", { name: "Find in review" })).toBeNull();
  fireEvent.click(first);
  expect(slot.getByRole("navigation", { name: "Chapters" })).toBeTruthy();
  slot.lifecycle.unmount();
});

test("the Overview comes before the chapters: the band and the chapters list show it, n leaves it for chapter 1, and p comes back", async () => {
  fakeSize(1400, 900);
  const slot = await renderWorkspace();
  const nav = within(slot.getByRole("navigation", { name: "Chapters" }).parentElement!.parentElement!);
  fireEvent.click(nav.getByRole("button", { name: "Overview" }));
  expect(await slot.findByRole("heading", { name: "Parse rows" })).toBeTruthy();
  expect(within(slot.getByRole("navigation", { name: "Breadcrumb" })).getByText("Overview")).toBeTruthy();
  expect(nav.getByRole("button", { name: "Overview" }).getAttribute("aria-current")).toBe("page");
  fireEvent.keyDown(document.body, { key: "n" });
  await slot.findByTestId("filediff");
  fireEvent.keyDown(document.body, { key: "p" });
  expect(await slot.findByRole("heading", { name: "Parse rows" })).toBeTruthy();
  slot.lifecycle.unmount();
});

test("where the browser can't go full screen, as on an iPhone, Full screen covers the window from the top layer, overlays and all", async () => {
  fakeSize(390, 844);
  const show = vi.fn(), hide = vi.fn();
  Object.defineProperty(HTMLElement.prototype, "showPopover", { configurable: true, value: show });
  Object.defineProperty(HTMLElement.prototype, "hidePopover", { configurable: true, value: hide });
  restores.push(() => { delete (HTMLElement.prototype as { showPopover?: unknown }).showPopover; delete (HTMLElement.prototype as { hidePopover?: unknown }).hidePopover; });
  const slot = await renderWorkspace();
  expect(document.fullscreenEnabled).toBeFalsy();
  const root = slot.getByRole("main").closest("[class*='@container/review']")!;
  fireEvent.click(await findReviewAction(slot, "Full screen"));
  expect(show.mock.contexts).toEqual([root]);
  expect(root.getAttribute("popover")).toBe("manual");
  // Clear of the notch, by all of its inset at the window's edge (lib/use-safe-area.ts); the dock, inside it, keeps
  // clear of the home indicator.
  expect(root.className.split(" ")).toEqual(expect.arrayContaining(["fixed", "inset-0", "pt-[var(--gr-safe-top,0px)]"]));
  expect((root as HTMLElement).style.getPropertyValue("--gr-safe-top")).toMatch(/^max\(0px, env\(safe-area-inset-top\) - 0px\)$/);
  expect(root.className).not.toContain("--gr-safe-bottom");
  expect(slot.getByRole("group", { name: "Review commands" }).className).toContain("var(--gr-safe-bottom,0px)");
  fireEvent.click(slot.getByRole("button", { name: /^pr-42, Chapters:/ }));
  fireEvent.click(within(slot.getByRole("dialog", { name: "Chapters" })).getByRole("button", { name: "Review actions" }));
  expect(root.contains(await slot.findByRole("button", { name: "Review settings…" }))).toBe(true);
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  fireEvent.click(await findReviewAction(slot, "Exit full screen"));
  expect(hide.mock.contexts).toEqual([root]);
  expect(root.hasAttribute("popover")).toBe(false);
  expect(root.className.split(" ")).not.toContain("fixed");
  // ⇧F covers it again. Esc closes the sheet still open over the code, and then leaves.
  fireEvent.keyDown(document.body, { key: "F", shiftKey: true });
  expect(root.getAttribute("popover")).toBe("manual");
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(slot.queryByRole("dialog", { name: "Chapters" })).toBeNull();
  expect(root.getAttribute("popover")).toBe("manual");
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(root.hasAttribute("popover")).toBe(false);
  slot.lifecycle.unmount();
});

test("where the browser can neither go full screen nor cover the window, there's no Full screen button", async () => {
  fakeSize(390, 844);
  const slot = await renderWorkspace();
  expect(within(slot.getByRole("group", { name: "Review commands" })).getByRole("button", { name: "Agent" })).toBeTruthy();
  expect(slot.queryByRole("button", { name: "Full screen" })).toBeNull();
  slot.lifecycle.unmount();
});

test("where the browser can go full screen, Full screen asks it to, for the workspace", async () => {
  fakeSize(1400, 900);
  const request = vi.fn(() => Promise.resolve());
  Object.defineProperty(document, "fullscreenEnabled", { configurable: true, value: true });
  Object.defineProperty(HTMLElement.prototype, "requestFullscreen", { configurable: true, value: request });
  restores.push(() => { delete (document as { fullscreenEnabled?: boolean }).fullscreenEnabled; delete (HTMLElement.prototype as { requestFullscreen?: unknown }).requestFullscreen; });
  const slot = await renderWorkspace();
  const root = band(slot).closest("[class*='@container/review']")!;
  fireEvent.click(await findReviewAction(slot, "Full screen"));
  expect(request.mock.contexts).toEqual([root]);
  expect(root.className.split(" ")).not.toContain("fixed");
  slot.lifecycle.unmount();
});
