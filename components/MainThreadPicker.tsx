// Choosing and starting a review's main thread, for the Main thread tab (components/MainThreadPanel.tsx): the one
// picker, a search over BB's threads grouped by how near the review they are, used for the tab's empty state and its
// Change thread menu alike; the New thread form, which also starts a New implementation agent; and Send a message and
// Detach, each asking in a dialog (a drawer on a phone).
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { experimental_ProviderModelPicker as ProviderModelPicker, useRpc, type PluginRpcResult } from "@get-bb/plugin-sdk/app";
import type { ComponentProps } from "react";
import { toast } from "sonner";
import type { rpcContract } from "../src/rpc-contract";
import { reviewIdentity } from "../lib/review-identity";
import { cn } from "../lib/utils";
import { useWorkspace } from "../lib/workspace-context";
import { sentNote } from "./SendNow";
import { TOUCH_CONTROL } from "./touch";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";
import { Icon } from "./ui/icon";
import { Input } from "./ui/input";
import { Textarea } from "./ui/textarea";

type Found = PluginRpcResult<(typeof rpcContract)["searchThreads"]>["threads"][number];
type Plan = PluginRpcResult<(typeof rpcContract)["newThreadPlan"]>;
type PickerValue = ComponentProps<typeof ProviderModelPicker>["value"];

/** A thread working now, whose Send waits for its turn to end. */
export const BUSY = new Set(["starting", "active", "stopping"]);
const ITEM = "flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-state-hover focus-visible:bg-state-hover focus-visible:outline-none";
const LABEL = "px-2 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wider text-subtle-foreground";

/** Moves focus between a menu's items, and from its first item back up to the search box before it. */
export function moveFocus(event: KeyboardEvent<HTMLElement>, search?: RefObject<HTMLInputElement | null>) {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  event.preventDefault();
  const items = Array.from(event.currentTarget.closest("[role=menu]")?.querySelectorAll<HTMLElement>("[role=menuitemradio], [role=menuitem]") ?? []);
  const at = items.indexOf(event.currentTarget);
  if (at === 0 && event.key === "ArrowUp" && search?.current) { search.current.focus(); return; }
  items[at + (event.key === "ArrowDown" ? 1 : -1)]?.focus();
}

type Group = "near" | "others" | "archived";
type Groups = Partial<Record<Group, Found[]>>;

/**
 * BB's threads for the query, in the groups asked for, from one searchThreads call; null until the first answer.
 * Asked again 250ms after typing stops. While the next answer loads, the last one stays.
 */
function useThreads(targetKey: string, query: string, groups: Group[]): { found: Groups | null; loading: boolean } {
  const rpc = useRpc<typeof rpcContract>();
  const [found, setFound] = useState<{ for: string; groups: Groups } | null>(null);
  const key = JSON.stringify([targetKey, query.trim(), groups]);
  useEffect(() => {
    let current = true;
    const timer = setTimeout(() => {
      rpc.call("searchThreads", { query: query.trim(), targetKey, groups }).then(({ threads, groups: answered }) => { if (current) setFound({ for: key, groups: answered ?? { near: threads } }); },
        () => { if (current) setFound({ for: key, groups: {} }); });
    }, query.trim() ? 250 : 0);
    return () => { current = false; clearTimeout(timer); };
    // The query and groups are in the key.
  }, [rpc, key]);
  return { found: found?.groups ?? null, loading: found?.for !== key };
}

/**
 * The one thread picker: a search box over BB's threads, then the threads the review records (its main thread and
 * those before it, in whatever project), those in its folder or on its branch, the rest of its project, and Other
 * projects and Archived as expanders, all from one searchThreads call. Each says its machine and whether it's working now. Choosing one
 * makes it the main thread (setMainThread), toasting where your Sends go now. `label` names the menu.
 */
export function ThreadPicker({ label, current, onChosen, searchRef, footer }: { label: string; current: string | null; onChosen: () => void; searchRef?: RefObject<HTMLInputElement | null>; footer?: ReactNode }) {
  const { targetKey, review } = useWorkspace();
  const rpc = useRpc<typeof rpcContract>();
  const ownSearch = useRef<HTMLInputElement>(null);
  const search = searchRef ?? ownSearch;
  const [query, setQuery] = useState("");
  const [others, setOthers] = useState(false);
  const [archived, setArchived] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  // One call for every group shown.
  const { found, loading } = useThreads(targetKey, query, ["near", ...others ? ["others" as const] : [], ...archived ? ["archived" as const] : []]);
  const near = found?.near ?? null;
  const shown = new Set<string>();
  const take = (threads: Found[] | null | undefined, keep: (thread: Found) => boolean) => (threads ?? []).filter((thread) => !shown.has(thread.id) && keep(thread) && shown.add(thread.id));
  const linked = take(near, (thread) => !!thread.linked);
  const here = take(near, (thread) => !!thread.here && !thread.archived);
  const project = take(near, (thread) => !thread.archived);
  const elsewhere = take(found?.others, (thread) => !thread.archived);
  const old = take(found?.archived, (thread) => thread.archived);
  const menuId = useId();
  async function choose(thread: Found) {
    if (thread.id === current) { onChosen(); return; }
    if (busy) return;
    setBusy(thread.id);
    try {
      const result = await rpc.call("setMainThread", { targetKey, threadId: thread.id });
      if (!result.ok) throw new Error(result.error);
      toast.success(thread.title ? `Your Sends go to ${thread.title} now.` : "Your Sends go to that thread now.");
      onChosen();
    } catch (failure) {
      toast.error(failure instanceof Error && failure.message ? failure.message : "Couldn’t change the main thread. Try again.");
    } finally { setBusy(null); }
  }
  const item = (thread: Found) => {
    const facts = [thread.linked === "before" ? "Before" : null, thread.machine, thread.projectId !== review.projectId ? thread.project : null, thread.archived ? "Archived" : BUSY.has(thread.status) ? "Working now" : null].filter(Boolean);
    return <button key={thread.id} type="button" role="menuitemradio" aria-checked={thread.id === current} aria-busy={busy === thread.id || undefined} onKeyDown={(event) => moveFocus(event, search)} onClick={() => void choose(thread)}
      className={cn(ITEM, TOUCH_CONTROL, "pointer-coarse:items-center")}>
      <Icon name={busy === thread.id ? "Loading" : "Check"} className={cn("mt-0.5 size-3.5 shrink-0 text-primary pointer-coarse:mt-0", busy === thread.id ? "animate-spin motion-reduce:animate-none" : thread.id !== current && "invisible")} aria-hidden />
      <span className="min-w-0 flex-1">
        <span className="block truncate">{thread.title ?? "Untitled thread"}</span>
        {facts.length > 0 && <span className="block truncate text-[11px] text-subtle-foreground">{facts.join(" · ")}</span>}
      </span>
    </button>;
  };
  const group = (name: string, threads: Found[]) => threads.length > 0 && <div role="group" aria-label={name}><p aria-hidden className={LABEL}>{name}</p>{threads.map(item)}</div>;
  const expander = (name: string, open: boolean, toggle: () => void, threads: Found[], loading: boolean) => <div>
    <button type="button" role="menuitem" aria-expanded={open} onKeyDown={(event) => moveFocus(event, search)} onClick={toggle} className={cn(ITEM, TOUCH_CONTROL, "items-center text-muted-foreground")}>
      <Icon name={open ? "ChevronDown" : "ChevronRight"} className="size-3.5 shrink-0" aria-hidden />{name}
    </button>
    {open && (loading ? <p role="status" className="px-2 py-1.5 text-xs text-muted-foreground">Looking…</p>
      : threads.length ? <div role="group" aria-label={name}>{threads.map(item)}</div>
      : <p className="px-2 py-1.5 text-xs text-muted-foreground">None{query.trim() ? " match" : ""}.</p>)}
  </div>;
  const folderReview = !!review.feature && !review.feature.folderGone;
  return <div className="flex min-h-0 flex-col">
    <div className="relative px-1 pb-1 pt-1">
      <Icon name="Search" className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden />
      <Input ref={search} type="search" aria-label="Search threads" aria-controls={menuId} placeholder="Search threads" value={query} className="h-8 pl-7 text-sm"
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => { if (event.key === "ArrowDown") { event.preventDefault(); document.getElementById(menuId)?.querySelector<HTMLElement>("[role=menuitemradio], [role=menuitem]")?.focus(); } }} />
    </div>
    <div id={menuId} role="menu" aria-label={label} aria-busy={loading || undefined} className="flex min-h-0 flex-col overflow-y-auto">
      {near === null ? <p role="status" className="px-2 py-1.5 text-xs text-muted-foreground">Finding threads…</p> : <>
        {group("This review’s threads", linked)}
        {group(folderReview ? "In this folder" : "On this branch", here)}
        {group("In this project", project)}
        {!linked.length && !here.length && !project.length && <p className="px-2 py-1.5 text-xs text-muted-foreground">{query.trim() ? "No thread in this project matches." : "No thread in this project yet."}</p>}
      </>}
      {expander("Other projects", others, () => setOthers(!others), elsewhere, others && !found?.others)}
      {expander("Archived", archived, () => setArchived(!archived), old, archived && !found?.archived)}
      {footer}
    </div>
  </div>;
}

/** The fields a fresh thread's choices send: the machine shown, and the agent only if you changed it, so the server's own order holds. */
function chosen(plan: Plan, agent: PickerValue | null, hostId: string | null) {
  const changed = agent && plan.agent && (agent.providerId !== plan.agent.providerId || agent.model !== plan.agent.model || agent.reasoningLevel !== plan.agent.reasoningLevel);
  return {
    // A worktree at a PR's head: always the machine the form shows, so the Implementation agent's own can't move it.
    ...plan.chooseMachine && hostId ? { machine: hostId } : {},
    ...changed ? { provider: agent.providerId, model: agent.model, effort: agent.reasoningLevel } : {},
  };
}

/**
 * The New thread form, in a dialog (a drawer on a phone): a brief, seeded with what the server would say; where the
 * thread goes, read-only, and on a PR with no folder, the machine; its agent, from the Implementation agent; Include
 * open comments; Let it push, the review's; and on someone else's PR, the warning. `handoff`: New implementation agent,
 * which names the thread it takes over from and can fork it instead. Started, it toasts and calls `onStarted`.
 */
export function NewThreadForm({ open, handoff = false, onOpenChange, onStarted }: { open: boolean; handoff?: boolean; onOpenChange: (open: boolean) => void; onStarted: (threadId: string) => void }) {
  const { targetKey, review } = useWorkspace();
  const rpc = useRpc<typeof rpcContract>();
  const [plan, setPlan] = useState<Plan | "failed" | null>(null);
  const [brief, setBrief] = useState("");
  const [agent, setAgent] = useState<PickerValue | null>(null);
  const [hostId, setHostId] = useState<string | null>(null);
  const [machines, setMachines] = useState<Array<{ hostId: string; name: string; connected: boolean }> | null>(null);
  const [withComments, setWithComments] = useState(false);
  const [letPush, setLetPush] = useState(false);
  const [fork, setFork] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const briefId = useId();
  useEffect(() => {
    if (!open) return;
    let current = true;
    setPlan(null); setError(null); setFork(false); setWithComments(false);
    rpc.call("newThreadPlan", { targetKey }).then((next) => {
      if (!current) return;
      setPlan(next);
      setBrief(next.brief);
      setAgent(next.agent ? { providerId: next.agent.providerId, model: next.agent.model, reasoningLevel: next.agent.reasoningLevel as PickerValue["reasoningLevel"] } : null);
      setHostId(next.hostId);
      setLetPush(next.letPush);
      if (next.chooseMachine) rpc.call("listMachines", null).then(({ machines: list }) => { if (current) setMachines(list); }, () => { if (current) setMachines([]); });
    }, () => { if (current) setPlan("failed"); });
    return () => { current = false; };
  }, [open, rpc, targetKey]);
  const ready = plan && plan !== "failed" ? plan : null;
  async function start() {
    if (!ready || busy || ready.problem) return;
    setBusy(true); setError(null);
    try {
      const changedPush = letPush !== ready.letPush;
      const result = await rpc.call("setMainThread", {
        targetKey, fresh: true, ...brief.trim() ? { brief: brief.trim() } : {}, ...changedPush ? { letPush } : {},
        ...fork ? { fork: true } : { ...chosen(ready, agent, hostId), ...withComments ? { withOpenComments: true } : {} },
      });
      if (!result.ok || !result.threadId) throw new Error(result.error ?? "Couldn’t start the thread. Try again.");
      // Let it push is the review's once the thread has started with it; a start that failed leaves it as it was.
      if (changedPush) await rpc.call("setLetPush", { targetKey, letPush }).then((set) => { if (!set.ok) toast.error(set.error ?? "Couldn’t keep Let it push when done for this review."); }, () => toast.error("Couldn’t keep Let it push when done for this review."));
      toast.success(fork ? "Forked the main thread: your Sends go to the fork now." : "Started a new main thread: your Sends go there now.");
      onOpenChange(false);
      onStarted(result.threadId);
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? failure.message : "Couldn’t start the thread. Try again.");
    } finally { setBusy(false); }
  }
  const id = reviewIdentity(review).id;
  const box = "mt-0.5 size-4 shrink-0 accent-primary";
  const row = "flex items-start gap-2.5 text-sm pointer-coarse:min-h-11 pointer-coarse:items-center";
  return <Dialog open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next); }}>
    <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
      <form className="grid gap-4" onSubmit={(event) => { event.preventDefault(); void start(); }}>
        <DialogHeader>
          <DialogTitle>{handoff ? "New implementation agent" : "New main thread"}</DialogTitle>
          <DialogDescription>For <span className="font-mono text-xs">{id}</span>. Your Sends go to it once it starts. Nothing goes to GitHub.</DialogDescription>
        </DialogHeader>
        {plan === null ? <p role="status" className="text-sm text-muted-foreground">Reading the review…</p>
          : plan === "failed" ? <p role="alert" className="text-sm text-destructive-text">Couldn’t read the review. Close this and try again.</p>
          : <>
            {handoff && plan.old && <div className="space-y-2">
              <p className="text-sm text-muted-foreground">Takes over from <span className="font-medium text-foreground">{plan.old.title ?? "the main thread"}</span>, with the comments out with it. That thread stays as it is.</p>
              <label className={row}><input type="checkbox" className={box} disabled={busy} checked={fork} onChange={(event) => setFork(event.target.checked)} />Fork it instead: keeps what it knows, and costs more</label>
            </div>}
            <label className="grid gap-1.5"><span id={briefId} className="text-sm font-medium">Brief</span>
              <Textarea aria-labelledby={briefId} rows={5} maxLength={20_000} disabled={busy} value={brief} className="min-h-24 bg-background text-sm" onChange={(event) => setBrief(event.target.value)} /></label>
            <p className="flex items-start gap-1.5 text-sm text-muted-foreground"><Icon name="Folder" className="mt-0.5 size-3.5 shrink-0" aria-hidden /><span>Starts {plan.where}{plan.machine && !plan.where.includes(plan.machine) ? ` on ${plan.machine}` : ""}.</span></p>
            {plan.chooseMachine && !fork && !plan.problem && <label className="flex flex-wrap items-center gap-2 text-sm"><span className="text-muted-foreground">Machine</span>
              <select aria-label="Machine" disabled={busy || !machines} value={hostId ?? ""} onChange={(event) => setHostId(event.target.value || null)} className="h-8 min-w-0 rounded-md border border-border bg-background px-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:h-11">
                {!hostId && <option value="">Choose a machine</option>}
                {hostId && !machines?.some((machine) => machine.hostId === hostId) && <option value={hostId}>{plan.machine ?? hostId}</option>}
                {machines?.map((machine) => <option key={machine.hostId} value={machine.hostId}>{machine.connected ? machine.name : `${machine.name} (offline)`}</option>)}
              </select></label>}
            {fork ? <p className="text-sm text-muted-foreground">A fork keeps the old thread’s agent and machine.</p>
              : agent ? <div className="flex flex-wrap items-center gap-2 text-sm"><span className="text-muted-foreground">Agent</span>
                <ProviderModelPicker value={agent} onChange={setAgent} disabled={busy} {...plan.chooseMachine && hostId ? { routing: { kind: "host" as const, hostId } } : {}} /></div>
              : <p className="text-sm text-muted-foreground">Runs on the project’s default agent.</p>}
            <label className={cn(row, (!plan.openComments || fork) && "opacity-60")}><input type="checkbox" className={box} disabled={busy || !plan.openComments || fork} checked={withComments && !fork} onChange={(event) => setWithComments(event.target.checked)} />Include open comments ({plan.openComments})</label>
            <label className={row}><input type="checkbox" className={box} disabled={busy} checked={letPush} onChange={(event) => setLetPush(event.target.checked)} />Let it push when done</label>
            {plan.theirs && <p className="flex items-start gap-1.5 text-xs leading-relaxed text-warning-text"><Icon name="AlertTriangle" className="mt-0.5 size-3.5 shrink-0" aria-hidden /><span>{plan.theirs} A push puts commits on their branch.</span></p>}
            {plan.problem && <p role="alert" className="text-sm text-destructive-text">{plan.problem}</p>}
            {error && <p role="alert" className="text-sm text-destructive-text">{error}</p>}
          </>}
        <DialogFooter className="gap-2 sm:space-x-0">
          <Button type="button" variant="outline" className={TOUCH_CONTROL} onClick={() => { if (!busy) onOpenChange(false); }}>Cancel</Button>
          <Button type="submit" className={cn("aria-disabled:opacity-50", TOUCH_CONTROL)} aria-disabled={!ready || !!ready.problem || busy || undefined}>{busy ? "Starting…" : fork ? "Fork thread" : "Start thread"}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}

/**
 * Send a message…: free text to the main thread, after its turn if it's busy. On someone else's PR it asks first,
 * with Send anyway; with no main thread it offers the picker (`onNoThread`).
 */
export function SendMessageDialog({ open, onOpenChange, onNoThread }: { open: boolean; onOpenChange: (open: boolean) => void; onNoThread: () => void }) {
  const { targetKey } = useWorkspace();
  const rpc = useRpc<typeof rpcContract>();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [warned, setWarned] = useState<{ warning: string; offers: Array<"anyway" | "start"> } | null>(null);
  useEffect(() => { if (open) setWarned(null); }, [open]);
  async function send(force = false) {
    if (!text.trim() || busy) return;
    setBusy(true);
    try {
      const result = await rpc.call("sendMessage", { targetKey, text: text.trim(), ...force ? { force } : {} });
      if (result.ok) { toast.success(sentNote(result.delivery, result.title, "your message")); setText(""); onOpenChange(false); }
      else setWarned(result);
    } catch (failure) {
      setWarned({ warning: failure instanceof Error ? failure.message : "Couldn’t send it. Try again.", offers: [] });
    } finally { setBusy(false); }
  }
  return <Dialog open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next); }}>
    <DialogContent className="sm:max-w-lg">
      <form className="grid gap-4" onSubmit={(event) => { event.preventDefault(); void send(); }}>
        <DialogHeader>
          <DialogTitle>Send a message</DialogTitle>
          <DialogDescription>To the main thread, in your words, after its current turn if it’s working. Nothing goes to GitHub.</DialogDescription>
        </DialogHeader>
        <Textarea aria-label="Message" autoFocus rows={5} maxLength={20_000} disabled={busy} value={text} className="min-h-24 bg-background text-sm" onChange={(event) => setText(event.target.value)} />
        {warned && <div role="alert" className="space-y-2 rounded-lg border border-warning/25 bg-warning/10 p-2.5 text-xs leading-relaxed text-warning-text">
          <p className="flex gap-1.5"><Icon name="AlertTriangle" className="mt-0.5 size-3.5 shrink-0" aria-hidden /><span>{warned.warning}</span></p>
          {warned.offers.length > 0 && <div className="flex flex-wrap gap-2">
            {warned.offers.includes("anyway") && <Button type="button" size="sm" className={TOUCH_CONTROL} aria-disabled={busy || undefined} onClick={() => void send(true)}>Send anyway</Button>}
            {warned.offers.includes("start") && <Button type="button" size="sm" variant={warned.offers.includes("anyway") ? "outline" : "default"} className={TOUCH_CONTROL} onClick={() => { onOpenChange(false); onNoThread(); }}>Choose a main thread</Button>}
          </div>}
        </div>}
        <DialogFooter className="gap-2 sm:space-x-0">
          <Button type="button" variant="outline" className={TOUCH_CONTROL} onClick={() => { if (!busy) onOpenChange(false); }}>Cancel</Button>
          {!warned?.offers.length && <Button type="submit" className={cn("aria-disabled:opacity-50", TOUCH_CONTROL)} aria-disabled={!text.trim() || busy || undefined}>{busy ? "Sending…" : "Send"}</Button>}
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}

/** Detach…, confirmed: the review has no main thread after it; the thread stays, among its earlier threads. */
export function DetachDialog({ open, title, onOpenChange, onDetached }: { open: boolean; title: string | null; onOpenChange: (open: boolean) => void; onDetached: () => void }) {
  const { targetKey } = useWorkspace();
  return <DetachConfirm targetKey={targetKey} open={open} title={title} onOpenChange={onOpenChange} onDetached={onDetached} />;
}

/** The confirmation itself, for a review named by `targetKey`, as a thread's Review tab has no workspace. */
export function DetachConfirm({ targetKey, open, title, onOpenChange, onDetached }: { targetKey: string; open: boolean; title: string | null; onOpenChange: (open: boolean) => void; onDetached: () => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const [busy, setBusy] = useState(false);
  async function detach() {
    if (busy) return;
    setBusy(true);
    try {
      const result = await rpc.call("detachMainThread", { targetKey });
      if (!result.ok) throw new Error(result.error);
      toast.success(`Detached ${title ?? "the main thread"}. Your Sends go nowhere until you choose one.`);
      onOpenChange(false);
      onDetached();
    } catch (failure) {
      toast.error(failure instanceof Error && failure.message ? failure.message : "Couldn’t detach it. Try again.");
    } finally { setBusy(false); }
  }
  return <Dialog open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next); }}>
    <DialogContent className="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>Detach the main thread?</DialogTitle>
        <DialogDescription>Your Sends stop going to {title ?? "it"}. The thread stays as it is, among this review’s earlier threads.</DialogDescription>
      </DialogHeader>
      <DialogFooter className="gap-2 sm:space-x-0">
        <Button type="button" variant="outline" className={TOUCH_CONTROL} onClick={() => { if (!busy) onOpenChange(false); }}>Cancel</Button>
        <Button type="button" variant="destructive" className={cn("aria-disabled:opacity-50", TOUCH_CONTROL)} aria-disabled={busy || undefined} onClick={() => void detach()}>{busy ? "Detaching…" : "Detach"}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
