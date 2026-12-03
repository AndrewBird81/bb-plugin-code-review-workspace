// The Main thread tab in BB's side panel (components/PanelTabs.tsx): the review's main thread, the thread that writes the
// code and gets your Sends, as BB's own chat beside the diff, its permissions the thread's own; which thread that is, on
// which machine, Change thread, ⋯ and Main thread ↗. With none, the tab is the picker (components/MainThreadPicker.tsx).
import { useEffect, useRef, useState } from "react";
import { experimental_useSidebarThreads, ThreadChat, useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../src/rpc-contract";
import type { MainThreadLink } from "../src/loop";
import { askChangeThread, useChangeThreadAsked, useMainThread } from "../lib/main-thread";
import { reviewIdentity } from "../lib/review-identity";
import { cn } from "../lib/utils";
import { useWorkspace } from "../lib/workspace-context";
import { ThreadName } from "./FixHandoff";
import { switchHint } from "../lib/commands";
import { TOUCH_CONTROL } from "./touch";
import { Button } from "./ui/button";
import { Hint } from "./ui/hint";
import { Icon, type IconName } from "./ui/icon";
import { BUSY, DetachDialog, moveFocus, NewThreadForm, SendMessageDialog, ThreadPicker } from "./MainThreadPicker";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";

/** Change main thread: the one picker (ThreadPicker), the main thread checked, then New implementation agent…, which opens its form. */
function ChangeMainThread({ current, onChanged, onStart }: { current: string | null; onChanged: () => void; onStart: () => void }) {
  const { targetKey } = useWorkspace();
  const [open, setOpen] = useState(false);
  // Asked for from Finish review's Change main thread: the menu opens with the tab. BB then focuses the tab's chat box,
  // so until a click or tap outside it, focus leaving doesn't close it.
  const takeAsk = useChangeThreadAsked(targetKey);
  const asked = useRef(false);
  useEffect(() => { if (takeAsk()) { asked.current = true; setOpen(true); } }, [takeAsk]);
  function openChange(next: boolean) {
    if (!next) asked.current = false;
    setOpen(next);
  }
  return <Popover open={open} onOpenChange={openChange}>
    <PopoverTrigger asChild>
      <Button variant="ghost" size="sm" aria-label="Change main thread" className={cn("h-7 shrink-0 px-2 text-xs text-muted-foreground", TOUCH_CONTROL)}>Change thread</Button>
    </PopoverTrigger>
    <PopoverContent align="end" mobileTitle="Change main thread" className="flex max-h-[70vh] w-80 flex-col p-1"
      onFocusOutside={(event) => { if (asked.current) event.preventDefault(); }} onPointerDownOutside={() => { asked.current = false; }}>
      <ThreadPicker label="Change main thread" current={current} onChosen={() => { openChange(false); onChanged(); }}
        footer={<div className="mt-1 border-t border-border pt-1">
          <button type="button" role="menuitem" onKeyDown={(event) => moveFocus(event)} onClick={() => { openChange(false); onStart(); }}
            className={cn("flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-state-hover focus-visible:bg-state-hover focus-visible:outline-none", TOUCH_CONTROL)}>
            <Icon name="Plus" className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />New implementation agent…
          </button>
        </div>} />
    </PopoverContent>
  </Popover>;
}

const MENU_ITEM = "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-state-hover focus-visible:bg-state-hover focus-visible:outline-none";
const until = (at: number | null) => at ? new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : null;

/**
 * The main thread's ⋯: Change thread, New implementation agent…, Send a message…, Earlier threads (n) with when each
 * stopped being the main thread and ↗, and Detach….
 */
function ThreadMenu({ onAct }: { onAct: (what: "change" | "handoff" | "message" | "detach") => void }) {
  const { targetKey } = useWorkspace();
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [open, setOpen] = useState(false);
  const [earlier, setEarlier] = useState<Array<{ threadId: string; title: string | null; until: number | null }> | null>(null);
  const [showEarlier, setShowEarlier] = useState(false);
  useEffect(() => {
    if (!open) return;
    let current = true;
    rpc.call("mainThreadInfo", { targetKey }).then((info) => { if (current) setEarlier(info.implementers); }, () => { if (current) setEarlier([]); });
    return () => { current = false; };
  }, [open, rpc, targetKey]);
  const act = (what: Parameters<typeof onAct>[0]) => () => { setOpen(false); onAct(what); };
  const item = (label: string, icon: IconName, onClick: () => void, extra?: Record<string, unknown>) => <button type="button" role="menuitem" onKeyDown={(event) => moveFocus(event)} onClick={onClick} className={cn(MENU_ITEM, TOUCH_CONTROL)} {...extra}>
    <Icon name={icon} className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />{label}
  </button>;
  return <Popover open={open} onOpenChange={(next) => { setOpen(next); if (!next) setShowEarlier(false); }}>
    <PopoverTrigger asChild>
      <Button variant="ghost" size="sm" aria-label="Main thread options" className={cn("h-7 w-7 shrink-0 px-0 text-muted-foreground", TOUCH_CONTROL)}><Icon name="MoreHorizontal" aria-hidden /></Button>
    </PopoverTrigger>
    <PopoverContent align="end" mobileTitle="Main thread options" className="w-72 p-1">
      <div role="menu" aria-label="Main thread options" className="flex flex-col">
        {item("Change thread", "ArrowUpDown", act("change"))}
        {item("New implementation agent…", "Plus", act("handoff"))}
        {item("Send a message…", "Send", act("message"))}
        {item(earlier === null ? "Earlier threads" : `Earlier threads (${earlier.length})`, showEarlier ? "ChevronDown" : "ChevronRight", () => setShowEarlier(!showEarlier), { "aria-expanded": showEarlier, "aria-disabled": earlier?.length === 0 || undefined })}
        {showEarlier && earlier && earlier.length > 0 && <div role="group" aria-label="Earlier threads">
          {earlier.map((thread) => <button key={thread.threadId} type="button" role="menuitem" onKeyDown={(event) => moveFocus(event)} onClick={() => { setOpen(false); navigate.toThread(thread.threadId); }} className={cn(MENU_ITEM, TOUCH_CONTROL, "pl-7")}>
            <span className="min-w-0 flex-1">
              <span className="block truncate">{thread.title ?? "Untitled thread"}</span>
              {thread.until && <span className="block text-[11px] text-subtle-foreground">Until {until(thread.until)}</span>}
            </span>
            <Icon name="ArrowUpRight" className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          </button>)}
        </div>}
        <div role="separator" className="my-1 h-px bg-border" />
        {item("Detach…", "X", act("detach"))}
      </div>
    </PopoverContent>
  </Popover>;
}

/** Which thread it is, on which machine, and whether it's working now, so a Send waits for its turn; Change thread, Main thread ↗ and ⋯, on one row. */
function ThreadLine({ thread, onChanged, onAct }: { thread: MainThreadLink; onChanged: () => void; onAct: (what: "change" | "handoff" | "message" | "detach" | "start") => void }) {
  const navigate = useBbNavigate();
  const listed = experimental_useSidebarThreads().threads.find((item) => item.id === thread.threadId);
  const working = thread.state === "open" && !!listed && BUSY.has(listed.status);
  // One row at any width: the thread's name and facts give way, cut at their end; the actions keep their place.
  return <div data-thread-line className="flex min-h-9 shrink-0 items-center gap-1.5 border-b border-border py-1 pl-3 pr-1.5 text-xs text-muted-foreground">
    <span className="flex min-w-0 flex-1 flex-col">
      <span className="min-w-0 truncate"><ThreadName threadId={thread.threadId} title={thread.title} /></span>
      {(thread.machine || working) && <span className="flex min-w-0 items-center gap-1 truncate">
        {thread.machine && <><Icon name="Laptop" className="size-3.5 shrink-0" aria-hidden /><span className="truncate">{thread.machine}</span></>}
        {working && <span className="truncate">{thread.machine ? "· " : ""}Working: a Send waits for its turn</span>}
      </span>}
    </span>
    <ChangeMainThread current={thread.threadId} onChanged={onChanged} onStart={() => onAct("handoff")} />
    {thread.state !== "gone" && <Hint label={switchHint("Go to the main thread")}><Button variant="ghost" size="sm" className={cn("h-7 shrink-0 gap-1 px-2 text-xs text-muted-foreground", TOUCH_CONTROL)} onClick={() => navigate.toThread(thread.threadId)}>Main thread<Icon name="ArrowUpRight" className="size-3.5" aria-hidden /></Button></Hint>}
    <ThreadMenu onAct={onAct} />
  </div>;
}

/**
 * With no main thread, the tab is the picker: "No thread works on this yet.", New main thread… first, then the search.
 * Asked for (Finish review's Choose, Send now, Push, the switch key), the search takes the focus.
 */
function NoThread({ onChanged, onStart }: { onChanged: () => void; onStart: () => void }) {
  const { targetKey } = useWorkspace();
  const search = useRef<HTMLInputElement>(null);
  const takeAsk = useChangeThreadAsked(targetKey);
  useEffect(() => { if (takeAsk()) search.current?.focus(); }, [takeAsk]);
  return <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3">
    <p className="text-sm text-muted-foreground">No thread works on this yet. Start one, or pick the thread working on the change: your Sends go there.</p>
    <Button className={cn("self-start gap-1.5", TOUCH_CONTROL)} onClick={onStart}><Icon name="Plus" aria-hidden />New main thread…</Button>
    <p className="pt-2 text-xs font-medium text-muted-foreground">Or pick one</p>
    <ThreadPicker label="Choose main thread" current={null} onChosen={onChanged} searchRef={search} />
  </div>;
}

/**
 * The Main thread tab: its header names it and the review's id, `Main thread · api:snooze-checks`; a line
 * says which thread it is, on which machine, and whether it's working now, with Change thread and Main thread ↗; then
 * the thread's chat, which can't widen its permissions. An archived thread shows its conversation without a box to write
 * in. `active`: the tab shows, so it reads the main thread and BB's thread list.
 */
export function MainThreadPanel({ active }: { active: boolean }) {
  const { targetKey, review, panel } = useWorkspace();
  const { thread, reload } = useMainThread(targetKey, review, active);
  // The form, a message, or Detach, each in its dialog.
  const [dialog, setDialog] = useState<"start" | "handoff" | "message" | "detach" | null>(null);
  const notice = (text: string) => <p role="status" className="m-3 rounded-lg border border-border bg-muted/25 p-3 text-sm text-muted-foreground">{text}</p>;
  const onAct = (what: "change" | "handoff" | "message" | "detach" | "start") => { if (what === "change") askChangeThread(targetKey); else setDialog(what); };
  return <section aria-label="Main thread" className="flex h-full min-h-0 flex-1 flex-col">
    <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border pl-3 pr-1.5">
      <Icon name="Code" className="size-4 shrink-0 text-primary" aria-hidden />
      <h2 className="min-w-0 flex-1 truncate text-sm font-medium">Main thread<span className="font-normal text-muted-foreground"> · <span className="font-mono text-xs">{reviewIdentity(review).id}</span></span></h2>
    </div>
    {/* BB's thread list is read only while the tab shows. */}
    {thread && active && <ThreadLine thread={thread} onChanged={reload} onAct={onAct} />}
    {thread === undefined ? <p role="status" className="p-3 text-sm text-muted-foreground">Loading the main thread…</p>
      : thread === null ? <NoThread onChanged={reload} onStart={() => setDialog("start")} />
      : thread.state === "gone" ? notice("The main thread was deleted. Your next Send starts a fresh thread, or choose another with Change thread.")
      : <>
        {thread.state === "archived" && <p role="status" className="shrink-0 border-b border-warning/20 bg-warning/10 px-3 py-2 text-xs text-warning-text">This thread is archived. Your next Send offers to unarchive it or start a fresh thread, or choose another with Change thread.</p>}
        <ThreadChat key={thread.threadId} threadId={thread.threadId} variant={thread.state === "archived" ? "timeline" : "compact"} permissionPolicy="inherit" className="min-h-0 flex-1" />
      </>}
    <NewThreadForm open={dialog === "start" || dialog === "handoff"} handoff={dialog === "handoff"} onOpenChange={(open) => { if (!open) setDialog(null); }} onStarted={() => { reload(); panel.open("main"); }} />
    <SendMessageDialog open={dialog === "message"} onOpenChange={(open) => { if (!open) setDialog(null); }} onNoThread={() => askChangeThread(targetKey)} />
    <DetachDialog open={dialog === "detach"} title={thread?.title ?? null} onOpenChange={(open) => { if (!open) setDialog(null); }} onDetached={reload} />
  </section>;
}
