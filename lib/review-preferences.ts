// Shared defaults have no validation/runtime dependencies in the app bundle.
import { defaultKnobs, type Knobs } from "./knobs";

/** A custom agent selection, in bb's terms. Service tiers are provider-defined ids. */
export interface AgentExecution {
  /** The machine the agent runs on; absent runs it on the bb server. */
  hostId?: string;
  providerId: string;
  model: string;
  /** Provider-defined, like the service tier: bb's providers add levels the SDK's types don't list. */
  reasoningLevel: string;
  permissionMode: "accept-edits" | "auto" | "full";
  serviceTier?: string;
}

export interface Focus {
  id: string;
  label: string;
  enabled: boolean;
  template?: string;
  instructions?: string;
  agent: Omit<AgentExecution, "hostId" | "permissionMode"> | null;
}

export interface FocusSettings {
  enabled: boolean;
  allowFullPermissions?: boolean;
  githubLabel: boolean;
  mergeEffort: "same" | "high";
  focuses: Focus[];
}

export const defaultFocusSettings: FocusSettings = {
  enabled: false,
  githubLabel: true,
  mergeEffort: "same",
  focuses: [
    { id: "docs", label: "Docs", enabled: true, template: "docs", agent: null },
    { id: "rules", label: "Repo rules", enabled: false, template: "rules", agent: null },
    { id: "bugs", label: "Bugs", enabled: false, template: "bugs", agent: null },
    { id: "errors", label: "Error handling", enabled: false, template: "errors", agent: null },
    { id: "tests", label: "Tests", enabled: false, template: "tests", agent: null },
    { id: "types", label: "Types", enabled: false, template: "types", agent: null },
    { id: "security", label: "Security", enabled: false, template: "security", agent: null },
  ],
};

export interface ReviewPreferences {
  guideDetail: "concise" | "standard" | "detailed";
  guideInstructions: string;
  assistantInstructions: string;
  /** The assistant's first message once a review's guide is ready and it has no conversation; blank skips it. */
  automaticReview: string;
  diffLayout: "split" | "unified";
  /** How a file the PR adds or deletes whole draws: as a file, its code with a rail beside it, or as a diff. */
  newFiles: "file" | "diff";
  /** How a Markdown file opens: its diff, or rendered as GitHub's rich diff shows it. Each file's row switches it too. */
  markdownFiles: "source" | "rendered";
  /** What a re-review's diff opens on, once it has changed since your review: only those changes, or all of the PR's. */
  rereviewShows: "since" | "all";
  /** null uses the execution defaults bb remembers for the review's project. */
  guideAgent: AgentExecution | null;
  assistantAgent: AgentExecution | null;
  /** What the threads the plugin starts to write code run on: fixers, fresh main threads, Fix in a new thread. null uses the project's defaults, never the review agent's. */
  implementationAgent: AgentExecution | null;
  /** Which author replies on your threads make a review your turn: questions for you, or any reply. */
  wakeOnReplies: "questions" | "any";
  /** After the author pushes, the assistant checks your feedback: never, to show progress, or also to bring the review back when everything is addressed. */
  pushChecks: "off" | "progress" | "ready";
  /** Track PRs you're asked to review or have reviewed on GitHub, not only reviews started in bb. */
  trackGithubReviews: boolean;
  /** Also track requests for a team you're on, not only requests for you. Teams can ask for many reviews. */
  trackTeamRequests: boolean;
  /** Start a guide when your review is requested in these repositories: "owner/repo", "owner/*", or "*". */
  autoStartRepos: string[];
  /** The assistant's first message when a review comes back to you; blank turns the automatic check off. */
  verificationPrompt: string;
  /** Whose PRs agents start on with no click: members and collaborators of the repository, or anyone. Your own PRs and local reviews always. */
  unattendedAuthors: "members" | "anyone";
  /** The review agent may run the repo's documented tests and linters on a trusted author's PR, in a temporary worktree. */
  runRepoChecks: boolean;
  /** Needs review and pinned reviews in BB's thread list, which Code Review Workspace adds to by hand. */
  threadListReviews: boolean;
  /** Whether the review agent and focuses leave out nitpicks: on others' PRs, and on your own PRs and local changes. */
  skipNitpicks: { others: boolean; own: boolean };
  /** Feature switches and tuning (lib/knobs.ts), saved apart from the rest. */
  knobs: Knobs;
  /** Focus configuration, saved apart from value; no execution until Phase 1. */
  focuses: FocusSettings;
}

/** Assistant instructions share bb's 4,096-character instructions with the fixed rules and the guide. */
export const ASSISTANT_INSTRUCTIONS_LIMIT = 2000;

export const defaultPreferences: ReviewPreferences = {
  guideDetail: "standard", guideInstructions: "", assistantInstructions: "",
  automaticReview: [
    "Review this change for defects a careful senior engineer would block on or want fixed. Precision over recall: a wrong comment costs the reviewer's trust.",
    "1. Start with read_pr_context: what the PR says it does, linked tickets, the repo's review rules, CI, and what other reviewers already raised.",
    "2. Read the whole diff, high-risk chapters first. Before you comment, confirm the problem with read_file (callers, the base version). If you can't confirm it, don't comment; ask a question only when the answer decides whether there's a bug.",
    "3. Skip formatting, anything a linter or CI reports, lockfiles, generated files, and anything an existing GitHub thread already raises. Comments and docs the diff adds aren't style: a ticket or issue id in a code comment, wording a reader can't follow the first time, or a comment that only restates the code is worth a comment.",
    "4. One issue per add_draft_comment, on the line the fix goes. Start with **Blocking:**, **Should fix:**, **Question:** or **Nit:**. Say what fails (input → wrong result), then the fix; when the fix replaces specific lines, add a ```suggestion block. Put how you confirmed it in evidence, with file:line: only what you read or ran.",
    "5. At most 10 comments besides Nits; keep the most severe. Your instructions say whether to leave Nits out.",
    "6. Then set_review_summary: 2–5 bullets, blockers first with file:line, and anything you couldn't check. Suggest APPROVE only if nothing blocks and you read every non-generated file, REQUEST_CHANGES only for a verified blocking issue, otherwise COMMENT.",
  ].join("\n"),
  diffLayout: "split", newFiles: "file", markdownFiles: "source", rereviewShows: "since", guideAgent: null, assistantAgent: null, implementationAgent: null,
  wakeOnReplies: "questions", pushChecks: "off", trackGithubReviews: true, trackTeamRequests: false, autoStartRepos: [],
  verificationPrompt: "Check whether the author properly addressed each piece of my earlier feedback. Start with list_feedback and read_changes_since_review, and read files with read_file when you need context.\nRecord a verdict with one line of evidence for every item with assess_feedback.\nThen look for new problems the fix commits introduce, and add each as an inline draft comment.\nDraft a reply with draft_thread_reply only on open threads where one adds something: what's still missing, or a short thanks naming the fixing commit. Keep everything terse.",
  unattendedAuthors: "members", runRepoChecks: false, threadListReviews: true, skipNitpicks: { others: true, own: false },
  knobs: defaultKnobs, focuses: defaultFocusSettings,
};

/** An auto-start repository: "*", "owner/*", or "owner/repo", as GitHub spells them, trimmed and lowercase. */
export const REPO_PATTERN = /^(\*|[a-z0-9-]+\/(\*|[a-z0-9_.-]+))$/;
/** How many auto-start repositories Settings saves. */
export const AUTO_START_REPOS_LIMIT = 50;
