import { createContext, memo, useContext, useRef, useState, type KeyboardEvent, type ReactNode, type Ref, type RefObject } from "react";
import { Markdown } from "@get-bb/plugin-sdk/app";
import { diffWords } from "diff";
import { githubThreadOf, isLocal, linesOf, postable, sameLocation, SEVERITIES, SEVERITY_LABEL, type CommentLocation, type Discussion, type DiscussionEntry, type DraftComment, type Severity } from "../src/draft";
import type { GithubThreadContext } from "../src/discussions";
import type { ReviewLifecycle } from "../src/store";
import { DoneForMe, DoneLine } from "./comments/DoneForMe";
import { Clamped } from "./comments/CommentCard";
import { draftItemId, draftState, isDoneForMe, draftStatus, privateItemId, sentCheck, STATE_LABEL, type CommentChecks } from "../lib/comments";
import { composing } from "../lib/composing";
import { linkImages } from "../lib/link-images";
import { setCommentOpen, useCommentOpen } from "../lib/comments-fold";
import { useKnob } from "../lib/settings";
import { useSeenInView } from "../lib/use-seen-in-view";
import { cn } from "../lib/utils";
import { useFill } from "../lib/workspace-context";
import { Button } from "./ui/button";
import { Icon } from "./ui/icon";
import { InlineCode } from "./ui/inline-code";
import { Textarea } from "./ui/textarea";
import { Badge, SpeakerMark, TONE_TEXT } from "./ui/badge";
import { withLineBreaks } from "../src/line-breaks";
import { CommentPill } from "./comments/CommentPill";
import { CheckBadge, DraftIcon, draftEdge, notSubmitted, privately, SEVERITY_TONE } from "./comments/look";
import { useComments } from "./comments/store";
import { TOUCH_CONTROL, TOUCH_TARGET } from "./touch";
import { useStatusFacts } from "../lib/review-links";
import { age } from "./time-ago";
import { CommentEditorMenu } from "./OpenInEditor";
import { ChooseToSend, SendNow, useSendable } from "./SendNow";
import { FixButtons, FixCheckBadge, FixReport, FixUndo, marksPreExisting, type FixChange } from "./comments/FixTracking";

/** The draft as the diff shows it, under each comment's line. DraftProvider owns the draft and provides this. */
export interface InlineDraft {
  /** The review, whose comments' folding and threads the cards read (components/comments/store.ts). */
  targetKey?: string;
  comments: DraftComment[];
  /** Comments drafted against an older diff, which Submit warns about. */
  stale: CommentLocation[];
  /** Discussions with the review assistant, under their line's comment or in its place. */
  discussions: Discussion[];
  /** The draft loaded and its PR is open, so its comments can change. */
  editable: boolean;
  busy: boolean;
  /** A comment is being written, so no other can be opened for editing. */
  writing: boolean;
  /** Nit comments are hidden, except where the comment box is open. */
  hideNits?: boolean;
  /** Where the diff shows the comment box, under its last line, while it's open there. `asking` when it writes to the agent. */
  composer: (CommentLocation & { startLine?: number; editing: boolean; asking: boolean }) | null;
  /** The line whose comment the box is open on, in the diff or the panel. */
  editingAt: CommentLocation | null;
  /** Open the comment box at a line, or lines from `startLine`, on the line's comment if it has one; a new comment starts with `start`. */
  open(at: CommentLocation & { startLine?: number }, start?: CommentStart): void;
  /** Open a box at a line for a message to the review assistant. */
  ask(at: CommentLocation, thread?: GithubThreadContext): void;
  canAskThread?: boolean;
  doneForMe?: ReviewLifecycle["doneForMe"];
  remove(comment: DraftComment): void;
  /** Undo the agent's latest change in the discussion at a line. */
  undo(at: CommentLocation): void;
  /** Mark a comment as a problem in code the PR didn't change, or as from this PR. */
  markPreExisting?(comment: DraftComment, preExisting: boolean): void;
  /** Show the review assistant's chat, when the review has one. */
  chat: (() => void) | null;
  /** What the review agent's check found of each sent comment, by its id. */
  checks?: CommentChecks;
  /** Resolve or dismiss a sent comment, or reopen it: the reviewer's click alone. */
  setFix?(comment: DraftComment, state: FixChange): Promise<void>;
  /** The agent's comments you haven't reviewed yet (src/draft.ts Draft unseen). */
  unseen?: CommentLocation[];
  /** A card of the agent's comment at `at` was in view: it's reviewed. */
  markSeen?(at: CommentLocation): void;
}

/** The comment box's text. Apart from InlineDraft so that typing re-renders only the box, not the diff. */
export interface InlineComposer {
  body: string;
  /** The text isn't what the box opened with: yours, unsaved. Esc keeps it; only Cancel discards it. */
  edited?: boolean;
  /** A new comment's line has a comment, such as the agent's, written as you wrote: saving replaces it. */
  replacing?: boolean;
  /** The comment being edited changed since its box opened, as by the agent, to `now`, or was removed (null): saving replaces it, or puts it back. */
  changedWhileEditing?: { now: DraftComment | null } | null;
  /** A message to the agent at a line: what it gets with it, "It sees this comment and line 192." */
  askSees?: string;
  change(body: string): void;
  /** A line comment's severity, and its control; the summary has none. */
  severity?: Severity;
  changeSeverity?: (severity: Severity | undefined) => void;
  save(): void;
  /** Send the text to the review assistant instead of saving it. */
  askAgent(): void;
  cancel(): void;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  /** Why the server refused the last save. */
  error?: string | null;
  /** The guide is rebuilding for new commits, so the comment can't be saved yet. */
  rebuilding?: boolean;
  /** The save was refused because the text was written against an older diff: keep it on the current one. */
  keepOnCurrentDiff?: (() => void) | null;
  /** Add a suggested change for the box's lines, when they're new-file lines. */
  suggest?: (() => void) | null;
}

/** What a new comment's box starts with, such as a failing check quoted under Blocking. */
export interface CommentStart { body: string; severity?: Severity }

export const InlineDraftContext = createContext<InlineDraft | null>(null);
export const InlineComposerContext = createContext<InlineComposer | null>(null);

/** Marks a line's comment and discussion in the diff, so the panel can scroll to them. */
export const locationKey = (at: CommentLocation) => `${at.file}:${at.line}:${at.side}`;

// The diff renders these inside its code view, so set the text style instead of inheriting the code's; at a measure of
// 72 characters, as a thread's card.
const card = "min-w-0 [overflow-wrap:anywhere] [&_pre]:max-w-full [&_pre]:overflow-x-auto [&_pre]:whitespace-pre [&_pre_code]:whitespace-pre mx-2 my-2 max-w-[min(72ch,calc(100%-1rem))] overflow-hidden rounded-lg bg-card [contain:inline-size] font-sans text-sm leading-[1.55] whitespace-normal text-foreground shadow-md";
/** A card's title row, and the small actions in it. */
export const bar = "flex min-h-9 flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1.5 text-xs text-muted-foreground";
export const action = cn("h-7 px-2 text-xs aria-disabled:pointer-events-none aria-disabled:opacity-50", TOUCH_CONTROL);
/** A card's action while the draft saves: aria-disabled, so a button pressed from the keyboard keeps the focus; `idle` disables it otherwise. */
const whileBusy = (busy: boolean, idle = false) => ({ disabled: idle && !busy, "aria-disabled": busy || undefined });

/** Who wrote it: the agent, in its own color, or you. */
function Speaker({ agent, children }: { agent: boolean; children: ReactNode }) {
  return <span className="flex items-center gap-1.5 text-xs font-medium text-foreground"><SpeakerMark agent={agent} />{children}</span>;
}

/**
 * A line's draft comment, its discussion with the agent, and the comment box while it's open there. Only in BB, so
 * dashed, with an edge in its words' color, and its state in words. With comments folded it's a one-line pill, unless
 * its box is open or you opened it.
 */
export const InlineLocation = memo(function InlineLocation({ at }: { at: CommentLocation }) {
  const draft = useContext(InlineDraftContext);
  const folded = useComments(draft?.targetKey, "folded");
  const facts = useStatusFacts();
  const comment = draft?.comments.find((c) => sameLocation(c, at));
  const id = comment ? draftItemId(at) : privateItemId(at);
  const opened = useCommentOpen(draft?.targetKey, id);
  if (!draft) return null;
  const discussion = draft.discussions.find((d) => sameLocation(d, at));
  const composer = draft.composer && sameLocation(draft.composer, at) ? draft.composer : null;
  const box = composer && (composer.editing ? "edit" : composer.asking ? "ask" : "new");
  if (!comment && !discussion && !box) return null;
  // Hide nits keeps a nit on an older diff: it holds Submit until it's edited or removed.
  if (draft.hideNits && comment?.severity === "nit" && !box && draftState(comment, draft.stale) !== "older-diff") return null;
  const edge = comment ? draftEdge(comment, draft.stale) : box === "ask" ? "agent" : "yours";
  const where = comment ? `${comment.file}:${linesOf(comment)}` : `${at.file}:${discussionLines(discussion ?? { ...at, entries: [], waiting: false })}`;
  const key = draft.targetKey;
  const message = discussion?.entries.filter((entry) => entry.kind === "message").at(-1);
  if (!comment && discussion && key && isDoneForMe(draft.doneForMe?.[id], message?.createdAt ?? null)) return <div data-draft-at={locationKey(at)}>
    <DoneLine targetKey={key} id={id} latest={message?.createdAt ?? null} who={discussion.entries[0]?.author === "agent" ? "Agent" : "You"} body={discussion.entries[0]?.body ?? ""} className={card} />
  </div>;
  if (folded && key && !box && !opened) {
    const fold = () => setCommentOpen(key, id, true);
    if (comment) {
      const talk = discussion?.entries.filter((entry) => entry.kind === "message").length ?? 0;
      const status = draftStatus(comment, draftState(comment, draft.stale), facts);
      const check = sentCheck(comment, draft.checks);
      return <div data-draft-at={locationKey(at)}><CommentPill frame={notSubmitted(edge)} icon={<DraftIcon edge={edge} mark={status.mark} />} who={null} words={status.label}
        stateBadge={isLocal(comment) ? <NotOnGithubBadge brief /> : comment.author === "agent" && draft.unseen?.some((place) => sameLocation(place, comment)) && <NewFromAgentBadge />} badge={check && <CheckBadge check={check} />}
        tag={comment.severity && SEVERITY_LABEL[comment.severity]} text={comment.body}
        more={talk ? `${talk} message${talk === 1 ? "" : "s"} with the agent` : null} name={`Draft comment on ${where}`} onShow={fold} /></div>;
    }
    const last = discussion!.entries.filter((entry) => entry.kind === "message").at(-1);
    return <div data-draft-at={locationKey(at)}><CommentPill frame={privately} icon={<Icon name="Lock" className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden />} who={null} words={STATE_LABEL.private}
      text={last?.body ?? ""} name={`Discussion with agent on ${where}`} onShow={fold} /></div>;
  }
  const refold = folded && key && opened && !box ? () => setCommentOpen(key, id, false) : null;
  return (
    <div data-draft-at={locationKey(at)} className={cn(card, comment || box ? notSubmitted(edge) : privately)}>
      {box === "edit" ? <ComposerBox mode="edit" /> : comment ? <CommentView comment={comment} draft={draft} discussed={!!discussion || box === "ask"} onFold={refold} /> : discussion && <DiscussionBar discussion={discussion} draft={draft} boxOpen={!!box} onFold={refold} />}
      {discussion && <DiscussionView discussion={discussion} titled={!!comment || box === "edit"} chat={draft.chat} busy={draft.busy} writing={draft.writing} onUndo={draft.editable && !box && !(draft.editingAt && sameLocation(draft.editingAt, at)) ? () => draft.undo(discussion) : undefined}
        onReply={draft.editable && !box ? () => draft.ask(comment ?? discussion) : undefined} />}
      {box && box !== "edit" && <ComposerBox mode={box} divided={!!(comment || discussion)} />}
    </div>
  );
});
InlineLocation.displayName = "InlineLocation";

/** Folds an opened card back to its pill, while comments are folded. */
function FoldButton({ onFold }: { onFold: () => void }) {
  return <Button variant="ghost" size="sm" aria-label="Fold" className={cn(action, "w-7 px-0 text-muted-foreground")} onClick={onFold}><Icon name="ChevronUp" className="size-3.5" aria-hidden /></Button>;
}

/**
 * A draft comment's one status line, with how long ago what it says happened: "Sent to Build snooze · Send 2 · 2m". A
 * thread's note in it shows its `code`, and nothing else of Markdown: they're its words.
 */
export function DraftStatus({ status }: { status: ReturnType<typeof draftStatus> }) {
  const { label, at } = status;
  const when = at === undefined ? null : age(at);
  return <span className="min-w-0 font-medium text-foreground"><InlineCode text={label} />{when && <span className="font-normal text-muted-foreground"> · {when}</span>}</span>;
}

/** `discussed`: the comment has a discussion with the agent, which Reply at its foot goes on with, in Ask agent's place. */
function CommentView({ comment, draft, discussed, onFold }: { comment: DraftComment; draft: InlineDraft; discussed: boolean; onFold: (() => void) | null }) {
  const state = draftState(comment, draft.stale);
  const facts = useStatusFacts();
  const status = draftStatus(comment, state, facts);
  const preExisting = useKnob("preExistingFindings");
  const sendable = useSendable(draft.editable ? draft.targetKey : undefined, comment);
  // What Send now warned, or why it failed, under the comment.
  const [sendNote, setSendNote] = useState<ReactNode>(null);
  // The agent's, new to you until its card has been in view.
  const unseen = comment.author === "agent" && !!draft.unseen?.some((at) => sameLocation(at, comment));
  const cardRef = useRef<HTMLElement>(null);
  useSeenInView(cardRef, unseen && !!draft.markSeen, () => draft.markSeen?.(comment));
  return (
    <article ref={cardRef} tabIndex={-1} aria-label={`Draft comment on ${comment.file}:${linesOf(comment)}`} className="outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50">
      <div className={bar}>
        {/* The icon stays beside its words, which wrap after it on a phone. */}
        <span className="flex min-w-0 items-baseline gap-2">
          <DraftIcon edge={draftEdge(comment, draft.stale)} mark={status.mark} className="translate-y-0.5" />
          <span className="min-w-0"><DraftStatus status={status} />{draft.targetKey && draft.setFix && <FixUndo targetKey={draft.targetKey} comment={comment} onFix={draft.setFix} />}</span>
        </span>
        {state === "older-diff" && comment.author === "agent" && <Badge tone="agent" size="sm" icon={<Icon name="Sparkles" aria-hidden />}>Agent</Badge>}
        {unseen && <NewFromAgentBadge />}
        {comment.startLine !== undefined && <span className="tabular-nums">Lines {linesOf(comment)}</span>}
        {comment.severity && <SeverityBadge severity={comment.severity} />}
        {isLocal(comment) && <NotOnGithubBadge />}
        {preExisting && comment.introduced === false && <PreExistingBadge />}
        <FixCheckBadge comment={comment} checks={draft.checks} />
        {onFold && <span className="-mr-1.5 ml-auto"><FoldButton onFold={onFold} /></span>}
      </div>
      <div className="space-y-2 px-3 pb-2.5"><CommentBody body={comment.body} link={comment.author === "agent"} />{comment.evidence && <AgentEvidence evidence={comment.evidence} />}<FixReport comment={comment} checks={draft.checks} />{sendNote}</div>
      {/* Every card's actions in one row under its words, which wraps on a phone. */}
      {draft.editable && <div className="-mt-1 flex flex-wrap gap-0.5 px-1.5 pb-1.5">
        {draft.setFix && draft.targetKey && <FixButtons targetKey={draft.targetKey} comment={comment} checks={draft.checks} busy={draft.busy} posts={facts.posts && postable(comment, facts.own)} className={action} onFix={draft.setFix} />}
        <Button variant="ghost" size="sm" className={action} {...whileBusy(draft.busy, draft.writing)} onClick={() => { if (!draft.busy && !draft.writing) draft.open(comment); }}>Edit</Button>
        {!discussed && <Button variant="ghost" size="sm" className={cn(action, TONE_TEXT.agent, "hover:text-(--ansi-13)")} {...whileBusy(draft.busy, draft.writing)} onClick={() => { if (!draft.busy && !draft.writing) draft.ask(comment); }}><Icon name="Sparkles" className="size-3.5" aria-hidden />Ask agent</Button>}
        {sendable === "choose" ? <ChooseToSend targetKey={draft.targetKey!} className={action} /> : sendable && <SendNow targetKey={draft.targetKey!} comment={comment} to={sendable} className={action} onNote={setSendNote} />}
        {preExisting && state !== "older-diff" && marksPreExisting(comment) && draft.markPreExisting && <Button variant="ghost" size="sm" className={action} {...whileBusy(draft.busy)} onClick={() => { if (!draft.busy) draft.markPreExisting!(comment, comment.introduced !== false); }}>{comment.introduced === false ? "Mark as from this PR" : "Mark as pre-existing"}</Button>}
        <Button variant="ghost" size="sm" className={cn(action, "hover:text-destructive-text")} {...whileBusy(draft.busy)} onClick={() => { if (!draft.busy) draft.remove(comment); }}>Remove</Button>
        <CommentEditorMenu comment={comment} />
      </div>}
      {state === "older-diff" && (!facts.posts || postable(comment, facts.own)) && <p className="border-t border-warning/20 bg-warning/10 px-3 py-1.5 text-xs text-warning-text">Drafted against an older diff. Edit and save it, or remove it, before you submit.</p>}
    </article>
  );
}

/** An agent's comment you haven't reviewed yet: on its card, pill and row, and under the summary that cites it. */
export const NEW_FROM_AGENT = "New from agent—not yet reviewed";
export function NewFromAgentBadge() {
  return <Badge tone="agent" size="sm" icon={<Icon name="Sparkles" aria-hidden />} title="The agent added it since you last looked. It stays marked until its card has been in view, or you edit it.">{NEW_FROM_AGENT}</Badge>;
}

/** How much a comment matters, on its card. */
export function SeverityBadge({ severity, size }: { severity: Severity; size?: "sm" | "md" }) {
  return <Badge tone={SEVERITY_TONE[severity]} size={size}>{SEVERITY_LABEL[severity]}</Badge>;
}

/** A problem in code the PR didn't change, beside the comment's severity (Settings' Keep pre-existing problems apart). */
export function PreExistingBadge() {
  return <Badge size="sm" icon={<Icon name="History" aria-hidden />} title="In code this PR didn’t change">Pre-existing</Badge>;
}

/**
 * A LOCAL comment, on a line only in the folder (src/draft.ts isLocal). `brief`: "Not on GitHub" under 440px wide, beside
 * a folded comment's state; its words one span, so the badge's gap doesn't open before " yet".
 */
export function NotOnGithubBadge({ brief = false }: { brief?: boolean }) {
  return <Badge size="sm" icon={<Icon name="FileDiff" aria-hidden />} title="On a line only in the folder. It goes with Send, and can’t post until it’s pushed.">{brief ? <span>Not on GitHub<span className="@max-[440px]/review:hidden"> yet</span></span> : "Not on GitHub yet"}</Badge>;
}

/** The comment box's choice of severity. */
export function SeveritySelect({ value, onChange, disabled, className }: { value?: Severity; onChange: (severity: Severity | undefined) => void; disabled: boolean; className?: string }) {
  return (
    <select aria-label="Severity" disabled={disabled} value={value ?? "none"} onChange={(event) => onChange(event.target.value === "none" ? undefined : event.target.value as Severity)}
      className={cn("h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground", TOUCH_CONTROL, className)}>
      <option value="none">No severity</option>
      {SEVERITIES.map((severity) => <option key={severity} value={severity}>{SEVERITY_LABEL[severity]}</option>)}
    </select>
  );
}

// A ```suggestion block, opened at the margin by 3 backticks or more: the lines it would put in place of the comment's,
// up to a fence at least as long.
const SUGGESTION = /^(`{3,})suggestion[ \t]*\n([\s\S]*?)^ {0,3}\1`*[ \t]*$/m;

/**
 * A comment's text, with each ```suggestion block shown as the code it would put in place of the comment's lines.
 * With `link`, for others' and agents' text, its Markdown shows images as links (linkImages); a suggestion is plain
 * text, shown as GitHub would apply it.
 */
export function CommentBody({ body, link = false }: { body: string; link?: boolean }) {
  // GitHub's editor writes CRLF. The parts run text, opening fence, suggestion, text, and so on.
  const parts = body.replace(/\r\n?/g, "\n").split(new RegExp(SUGGESTION, "gm"));
  return <div className="min-w-0 max-w-full space-y-2 overflow-hidden [overflow-wrap:anywhere] [&_pre]:max-w-full [&_pre]:overflow-x-auto [&_pre]:whitespace-pre [&_pre_code]:whitespace-pre">{parts.map((part, index) => index % 3 === 1 ? null : index % 3 === 2
    ? <figure key={index} aria-label="Suggested change" className="overflow-hidden rounded-md border border-border">
        <figcaption className="border-b border-border bg-muted/25 px-2 py-1 text-xs text-muted-foreground">Suggested change</figcaption>
        <pre className="overflow-x-auto bg-success/10 px-2 py-1.5 font-mono text-xs leading-relaxed"><code>{part.replace(/\n$/, "")}</code></pre>
      </figure>
    : part.trim() && <Markdown key={index} content={withLineBreaks(link ? linkImages(part.trim()) : part.trim())} className="text-sm leading-relaxed" />)}</div>;
}

/** How the agent confirmed its comment, folded under it in the agent's tint. It stays in BB: GitHub never gets it. */
export function AgentEvidence({ evidence }: { evidence: string }) {
  const [open, setOpen] = useState(false);
  return <div className="rounded-md border-l-2 border-(--ansi-13)/60 bg-(--ansi-13)/5">
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className={cn("flex min-h-7 w-full items-center gap-1.5 rounded-md px-2.5 text-left text-xs text-muted-foreground hover:text-foreground", TOUCH_CONTROL)}>
      <Icon name="Sparkles" className="size-3.5 shrink-0 text-(--ansi-13)" aria-hidden />How the agent checked<Icon name={open ? "ChevronDown" : "ChevronRight"} className="size-3" aria-hidden />
    </button>
    {open && <Markdown content={linkImages(evidence)} className="px-2.5 pb-1.5 text-sm leading-relaxed" />}
  </div>;
}

/** Heads a discussion with no comment: a question about the line, or one whose comment the agent removed. Private: it never leaves BB. */
function DiscussionBar({ discussion, draft, boxOpen, onFold }: { discussion: Discussion; draft: InlineDraft; boxOpen: boolean; onFold: (() => void) | null }) {
  const removed = discussion.entries.filter((entry) => entry.kind !== "message").slice(-1)[0]?.kind === "removed";
  return (
    <div className={bar}>
      <Icon name={removed ? "Trash2" : "Lock"} className={cn("size-3.5 shrink-0", removed ? "text-(--ansi-13)" : "text-subtle-foreground")} aria-hidden />
      <span className="font-medium text-foreground">{removed ? "Removed by agent" : STATE_LABEL.private}</span>
      {discussion.startLine !== undefined && <span className="tabular-nums">Lines {discussionLines(discussion)}</span>}
      {((draft.targetKey && !boxOpen) || onFold) && (
        <span className="-mr-1.5 ml-auto flex">
          {draft.targetKey && !boxOpen && <DoneForMe targetKey={draft.targetKey} id={privateItemId(discussion)} latest={discussion.entries.filter((entry) => entry.kind === "message").at(-1)?.createdAt ?? null} />}
          {onFold && <FoldButton onFold={onFold} />}
        </span>
      )}
    </div>
  );
}

/** A discussion's lines; its start may be either end of the lines the reviewer selected. */
const discussionLines = ({ startLine, line }: Discussion) => startLine === undefined ? `${line}` : `${Math.min(startLine, line)}–${Math.max(startLine, line)}`;

type Change = Exclude<DiscussionEntry["kind"], "message">;
const changeIcons: Record<Change, "Sparkles" | "Edit" | "Trash2" | "ArrowTurnBackward"> = { added: "Sparkles", edited: "Edit", removed: "Trash2", restored: "ArrowTurnBackward" };
const changeText = (kind: Change, summary: boolean) => kind === "restored" ? "You undid that change." : summary
  ? { added: "Agent wrote the summary.", edited: "Agent edited the summary.", removed: "Agent removed the summary." }[kind]
  : { added: "Agent added this comment.", edited: "Agent edited the comment.", removed: "Agent removed the comment." }[kind];

/** The agent's change in a discussion; an edit's Show changes opens its words struck and inserted, as the text has them. */
function ChangeEntry({ entry, summary, undo, busy }: { entry: DiscussionEntry; summary: boolean; undo?: () => void; busy: boolean }) {
  const [open, setOpen] = useState(false);
  const link = cn("relative h-auto p-0 text-xs not-italic", TOUCH_TARGET);
  return <div className="space-y-1.5">
    <p className="flex flex-wrap items-center gap-x-1.5 pl-0.5 text-xs italic text-muted-foreground">
      <Icon name={changeIcons[entry.kind as Change]} className="size-3 text-(--ansi-13)" aria-hidden />{changeText(entry.kind as Change, summary)}
      {entry.before !== undefined && <Button variant="link" size="sm" className={link} aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Hide changes" : "Show changes"}</Button>}
      {undo && <Button variant="link" size="sm" className={link} disabled={busy} onClick={undo}>Undo</Button>}
    </p>
    {open && entry.before !== undefined && <p aria-label="Changes" className="rounded-md border border-border bg-background px-2.5 py-1.5 text-sm leading-relaxed whitespace-pre-wrap break-words">
      {diffWords(entry.before, entry.body).map((part, index) => part.removed
        ? <del key={index} className="rounded-sm bg-diff-removed/15 decoration-diff-removed">{part.value}</del>
        : part.added ? <ins key={index} className="rounded-sm bg-diff-added/15 decoration-diff-added">{part.value}</ins>
        : <span key={index}>{part.value}</span>)}
    </p>}
  </div>;
}

/** A discussion with the agent, under a line's comment or the review summary. `onUndo` undoes the agent's latest change while it can be. */
export function DiscussionView({ discussion, titled, chat, busy = false, writing = false, onUndo, onReply, summary = false }: {
  discussion: Discussion; titled: boolean; chat: (() => void) | null; busy?: boolean; onUndo?: () => void; summary?: boolean;
  /** Reply at its foot goes on with it, as on a GitHub thread, its box opening there; it waits while another box holds text (`writing`). */
  onReply?: () => void; writing?: boolean;
}) {
  const last = discussion.entries[discussion.entries.length - 1];
  const unanswered = !discussion.waiting && last?.kind === "message" && last.author === "reviewer";
  const latestChange = discussion.entries.map((entry) => entry.kind !== "message").lastIndexOf(true);
  return (
    <section aria-label={summary ? "Discussion with agent on the review summary" : githubThreadOf(discussion) ? "Discussion with agent about this GitHub comment" : `Discussion with agent on ${discussion.file}:${discussionLines(discussion)}`} className={cn("space-y-3 bg-muted/30 px-3 py-2.5", titled && "border-t border-border")}>
      {titled && <p className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground"><Icon name="Lock" className="size-3 shrink-0 text-subtle-foreground" aria-hidden />{STATE_LABEL.private}</p>}
      {discussion.entries.map((entry, index) => entry.kind === "message"
        ? <div key={index} className={cn("min-w-0 space-y-1", entry.author === "agent" && "border-l-2 border-(--ansi-13)/60 pl-2.5")}>
            <Speaker agent={entry.author === "agent"}>{entry.author === "agent" ? "Agent" : "You"}<Icon name="Lock" className="size-3" aria-label="Private" /></Speaker>
            <div className="min-w-0 pl-6">{entry.author === "agent" ? <Clamped body={entry.body} link /> : <CommentBody body={entry.body} />}</div>
          </div>
        : <ChangeEntry key={index} entry={entry} summary={summary} undo={index === latestChange && discussion.undoable && onUndo ? onUndo : undefined} busy={busy} />)}
      {discussion.waiting
        ? <p role="status" className="flex items-center gap-2 pl-0.5 text-xs text-(--ansi-13)"><span aria-hidden className="flex gap-0.5">{[0, 1, 2].map((dot) => <span key={dot} className="size-1 rounded-full bg-current motion-safe:animate-bounce" style={{ animationDelay: `${dot * 140}ms` }} />)}</span>Waiting for agent…</p>
        : unanswered && <p className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
            The agent didn’t reply here.
            {chat && <Button variant="link" size="sm" className={cn("relative h-auto p-0 text-xs", TOUCH_TARGET)} onClick={chat}>Open its chat</Button>}
          </p>}
      {onReply && <div className="-mb-1 -ml-2 flex"><AgentReply at={discussion} disabled={busy || writing} onClick={onReply} /></div>}
    </section>
  );
}

/**
 * Reply, at a discussion's foot: as on a GitHub thread, but to the agent, in its tint. Its location lets the focus come
 * back to it once its box closes.
 */
export function AgentReply({ at, disabled, onClick }: { at: CommentLocation; disabled: boolean; onClick(): void }) {
  return <Button variant="ghost" size="sm" data-agent-reply={locationKey(at)} className={cn(action, TONE_TEXT.agent, "hover:text-(--ansi-13)")} disabled={disabled} onClick={onClick}>
    <Icon name="Sparkles" className="size-3.5" aria-hidden />Ask agent
  </Button>;
}

/** Cmd/Ctrl+Enter runs a box's primary action, when it can run; Esc cancels, without reaching a drawer around the panel. */
export function composerKeys(event: KeyboardEvent<HTMLTextAreaElement>, primary: (() => void) | null, cancel: () => void) {
  if (composing(event)) return;
  if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); primary?.(); }
  else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); cancel(); }
}

/** Under a comment's box: why its save was refused, or why it waits. */
export function ComposerNotes({ error, rebuilding, keepOnCurrentDiff }: Pick<InlineComposer, "error" | "rebuilding" | "keepOnCurrentDiff">) {
  return <>
    {rebuilding && <p className="text-xs text-muted-foreground">The guide is rebuilding for new commits; your text is kept. Save when it’s ready.</p>}
    {keepOnCurrentDiff && <p role="alert" className="flex flex-wrap items-center gap-x-2 text-xs text-warning-text">
      Written against an older diff. Check it still fits.
      <Button variant="link" size="sm" className={cn("relative h-auto p-0 text-xs", TOUCH_TARGET)} onClick={keepOnCurrentDiff}>Keep on current diff</Button>
    </p>}
    {error && <p role="alert" className="text-xs text-destructive-text">{error}</p>}
  </>;
}

/** The box for a new comment in the diff, an edit, or a message to the agent, wherever DraftProvider opened it. */
function ComposerBox({ mode, divided = false }: { mode: "new" | "edit" | "ask"; divided?: boolean }) {
  const draft = useContext(InlineDraftContext);
  const composer = useContext(InlineComposerContext);
  if (!draft?.composer || !composer) return null;
  const { startLine, line } = draft.composer;
  return <>
    {startLine !== undefined && <p className={cn("px-2.5 pt-2.5 text-xs text-muted-foreground tabular-nums", divided && "border-t border-border")}>Lines {startLine}–{line}</p>}
    <ComposerFields mode={mode} divided={divided && startLine === undefined} busy={draft.busy} composer={composer} />
  </>;
}

/** The comment box itself: a line comment's, the summary's, or a message to the agent about either. */
export function ComposerFields({ mode, subject = "comment", divided = false, busy, composer, controlsRef }: {
  mode: "new" | "edit" | "ask"; subject?: "comment" | "summary"; divided?: boolean; busy: boolean; composer: InlineComposer;
  /** Its buttons' row, which the draft keeps in view while you type. */
  controlsRef?: Ref<HTMLDivElement>;
}) {
  const empty = !composer.body.trim();
  const summary = subject === "summary";
  const primary = mode === "ask" ? composer.askAgent : composer.save;
  const fill = useFill();
  const held = busy || empty || mode !== "ask" && !!composer.rebuilding;
  const sees = summary ? "It sees the summary and the draft comments." : composer.askSees;
  const field = <Textarea
    ref={composer.textareaRef}
    aria-label={mode === "ask" ? "Message to agent" : summary ? "Review summary" : "Draft comment"}
    disabled={busy}
    value={composer.body}
    onChange={(event) => composer.change(event.target.value)}
    // Esc leaves your text; an unchanged box closes.
    onKeyDown={(event) => composerKeys(event, held ? null : primary, () => { if (busy) return; if (composer.edited) composer.textareaRef.current?.blur(); else composer.cancel(); })}
    placeholder={mode === "ask" ? summary ? "Ask about the summary, or say what to change" : "Ask about this comment…" : summary ? "What should the author know overall?" : "What should the author know?"}
    className={cn("bg-background text-sm", summary && mode !== "ask" ? "min-h-28" : "min-h-20", mode === "ask" && "border-0 shadow-none focus-visible:ring-0")}
  />;
  return (
    <div data-keyboard-box className={cn("space-y-2 p-2.5", divided && "border-t border-border")}>
      {mode === "ask" ? <div className="overflow-hidden rounded-md border border-input bg-background focus-within:ring-2 focus-within:ring-ring/50">
        {field}
        <p className="flex items-center gap-1.5 border-t border-border px-3 py-1.5 text-xs text-muted-foreground"><Icon name="Lock" className="size-3.5 shrink-0" aria-hidden />Private · only you and the agent</p>
      </div> : field}
      {mode === "new" && composer.replacing && <p role="status" className="text-xs text-warning-text">This line already has a comment. Saving yours replaces it.</p>}
      {mode === "edit" && !summary && composer.changedWhileEditing && <div role="status" className="space-y-1.5 text-xs text-warning-text">
        <p>{composer.changedWhileEditing.now ? "This line’s comment changed while you were editing. Saving yours replaces it:" : "This line’s comment was moved or removed while you were editing. Saving yours puts it back."}</p>
        {composer.changedWhileEditing.now && <div className="rounded-md bg-muted/40 px-2.5 py-1.5 text-foreground"><CommentBody body={composer.changedWhileEditing.now.body} link={composer.changedWhileEditing.now.author === "agent"} /></div>}
      </div>}
      {mode !== "ask" && <ComposerNotes error={composer.error} rebuilding={composer.rebuilding} keepOnCurrentDiff={composer.keepOnCurrentDiff} />}
      <div ref={controlsRef} data-composer-controls className="flex flex-wrap items-center justify-end gap-2">
        {mode === "ask" && <span className="mr-auto flex items-center gap-1.5 text-xs text-muted-foreground"><Icon name="Sparkles" className="size-3.5 shrink-0 text-(--ansi-13)" aria-hidden /><span>{sees}</span></span>}
        {mode !== "ask" && (composer.changeSeverity || composer.suggest) && <span className="mr-auto flex flex-wrap gap-2">
          {composer.changeSeverity && <SeveritySelect value={composer.severity} onChange={composer.changeSeverity} disabled={busy} />}
          {composer.suggest && <Button variant="outline" size="sm" className={TOUCH_CONTROL} disabled={busy} onClick={composer.suggest}><Icon name="Edit" className="size-3.5" aria-hidden />Suggest change</Button>}
        </span>}
        <Button variant="ghost" size="sm" className={TOUCH_CONTROL} disabled={busy} onClick={composer.cancel}>Cancel</Button>
        {mode === "new" && <Button variant="outline" size="sm" className={TOUCH_CONTROL} disabled={busy || empty} onClick={composer.askAgent}><Icon name="Sparkles" className="size-3.5 text-(--ansi-13)" aria-hidden />Ask agent</Button>}
        <Button size="sm" variant={fill} className={cn(TOUCH_CONTROL, mode === "ask" && "bg-(--ansi-13) text-background hover:bg-(--ansi-13)/90")} disabled={held} onClick={primary}>
          {mode === "ask" ? "Ask agent" : summary ? "Save summary" : mode === "edit" ? composer.changedWhileEditing?.now ? "Replace comment" : "Save comment" : composer.replacing ? "Replace comment" : "Add to draft"}
        </Button>
      </div>
    </div>
  );
}
