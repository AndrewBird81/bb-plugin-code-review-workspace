// Where each review's code is, for its identity (lib/review-identity.ts): a local review's repository, from its
// project's remote, and the machine its checkout is on, the bb server's, where `bb review` reads it; a folder's review's
// own folder, machine and repository. Derived for display, never stored: the top-level `repo` still means a PR.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { distinguish, reviewIdentity, type ReviewIdentity, type ReviewPlace } from "../lib/review-identity";
import { machineStatus } from "./machines";
import type { ReviewMeta } from "./store";
import type { AsyncStore } from "./store-queue";
import { runGh } from "./gh";

/** What bb says that a local review's place needs: each project's repository, and the bb server's name. */
export interface PlaceFacts { repos: ReadonlyMap<string, string>; machine?: string }

const NONE: PlaceFacts = { repos: new Map() };
/** How long bb's answer is reused: every list load and open review reads it. */
const FRESH_MS = 60_000;
const cache = new WeakMap<BbPluginApi, { at: number; facts: Promise<PlaceFacts> }>();

/** owner/repo from a remote's URL: https://github.com/o/r.git, git@github.com:o/r, ssh://git@host/o/r. */
export function remoteRepo(url: string | null | undefined): string | null {
  const match = url?.trim().match(/[/:]([^/:]+)\/([^/:]+?)(?:\.git)?\/?$/);
  return match ? `${match[1]}/${match[2]}` : null;
}

async function answer<T, F>(ask: () => Promise<T>, fallback: F): Promise<T | F> {
  try {
    return await ask();
  } catch {
    return fallback;
  }
}

/** bb's facts for local reviews' places, when `reviews` has one; read outside the store's lock, as it asks bb. */
export function placeFacts(bb: BbPluginApi, reviews: readonly Pick<ReviewMeta, "kind">[]): Promise<PlaceFacts> {
  if (!reviews.some((review) => review.kind === "ref")) return Promise.resolve(NONE);
  const cached = cache.get(bb);
  if (cached && Date.now() - cached.at < FRESH_MS) return cached.facts;
  const facts = (async (): Promise<PlaceFacts> => {
    // Without an answer, the ids name the folder, and no machine.
    const [projects, config] = await Promise.all([
      answer(() => bb.sdk.projects.list({ includePersonal: true }), []),
      answer(() => bb.sdk.system.config(), null),
    ]);
    const repos = new Map<string, string>();
    for (const project of projects) {
      const repo = remoteRepo(project.gitRemoteUrl);
      if (repo) repos.set(project.id, repo);
    }
    const machine = (await machineStatus(bb, config?.primaryHostId ?? undefined))?.name;
    return { repos, ...machine ? { machine } : {} };
  })();
  cache.set(bb, { at: Date.now(), facts });
  return facts;
}

/** Each review's place in `reviews`, your list, with what tells apart ids that would match. */
export function reviewPlaces(facts: PlaceFacts, reviews: readonly ReviewMeta[]): Map<string, ReviewPlace> {
  // A folder's review is where its folder is, on whichever machine (src/feature-review.ts).
  const placed = reviews.map((review) => review.kind !== "ref" ? review : review.feature ? { ...review, place: {
    ...review.feature.repo ? { repo: review.feature.repo } : {}, machine: review.feature.machine, path: review.feature.path,
  } } : { ...review, place: {
    ...review.projectId && facts.repos.get(review.projectId) ? { repo: facts.repos.get(review.projectId) } : {},
    ...facts.machine ? { machine: facts.machine } : {},
    ...review.cwd ? { path: review.cwd } : {},
  } });
  const apart = distinguish(placed);
  const places = new Map<string, ReviewPlace>();
  for (const review of placed) {
    const place = { ..."place" in review ? review.place : {}, ...apart.get(review.targetKey) };
    if (Object.keys(place).length) places.set(review.targetKey, place);
  }
  return places;
}

/** `review`'s identity among `reviews`, your list; `guideTitle` names a local review that has no name (lib/review-identity.ts). */
export function identityIn(facts: PlaceFacts, reviews: readonly ReviewMeta[], review: ReviewMeta, guideTitle?: string | null): ReviewIdentity {
  return reviewIdentity({ ...review, place: reviewPlaces(facts, [...reviews.filter((other) => other.targetKey !== review.targetKey), review]).get(review.targetKey) }, guideTitle);
}

/** A project as bb lists it, with its checkouts. */
interface RepoProject { id: string; sources: Array<{ hostId: string; path: string; isDefault: boolean }> }
const repoProjects = new WeakMap<BbPluginApi, { at: number; projects: Promise<Array<RepoProject & { repo: string | null; url: string | null }>> }>();

/** Each GitHub remote's repo by its name now, as GitHub redirects a renamed one: for the process's life, failures too. */
const canonical = new Map<string, Promise<string | null>>();
/** Remotes looked up at once. */
const CANONICAL_BATCH = 4;
const isGithub = (url: string | null | undefined) => !!url && /github\.com[/:]/i.test(url);

/** `repo`'s name on GitHub now, `owner/name`; null when gh can't say. */
function canonicalRepo(repo: string): Promise<string | null> {
  const key = repo.toLowerCase();
  let found = canonical.get(key);
  if (!found) {
    found = runGh(["api", `repos/${repo}`, "--jq", ".full_name"]).then((r) => r.code === 0 && /^[^/\s]+\/[^/\s]+$/.test(r.stdout.trim()) ? r.stdout.trim() : null, () => null);
    canonical.set(key, found);
  }
  return found;
}

/**
 * The BB project of a PR's repo, `owner/name`: the one whose remote names it, one with a checkout first, then the
 * lowest id; with none, one whose GitHub remote names the repo under an older name, as GitHub redirects a renamed one.
 * Null when none does, or bb can't list them.
 */
export async function repoProject(bb: BbPluginApi, repo: string | null | undefined): Promise<RepoProject | null> {
  if (!repo) return null;
  let cached = repoProjects.get(bb);
  if (!cached || Date.now() - cached.at >= FRESH_MS) {
    const projects = answer(async () => (await bb.sdk.projects.list({ includePersonal: true })).map((project) => ({
      id: project.id, repo: remoteRepo(project.gitRemoteUrl), url: project.gitRemoteUrl, sources: (project as { sources?: RepoProject["sources"] }).sources ?? [],
    })), null);
    // A list bb couldn't give is asked for again next time.
    const kept = { at: Date.now(), projects: projects.then((list) => { if (!list) repoProjects.delete(bb); return list ?? []; }) };
    repoProjects.set(bb, cached = kept);
  }
  const projects = await cached.projects;
  const best = (found: typeof projects) => found.sort((a, b) => Number(b.sources.length > 0) - Number(a.sources.length > 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0] ?? null;
  const direct = best(projects.filter((project) => project.repo?.toLowerCase() === repo.toLowerCase()));
  if (direct) return direct;
  // A miss: each GitHub remote by its name now, a few at a time.
  const github = projects.filter((project) => project.repo && isGithub(project.url));
  const names: Array<string | null> = [];
  for (let i = 0; i < github.length; i += CANONICAL_BATCH) names.push(...await Promise.all(github.slice(i, i + CANONICAL_BATCH).map((project) => canonicalRepo(project.repo!))));
  return best(github.filter((_, n) => names[n]?.toLowerCase() === repo.toLowerCase()));
}

/**
 * A PR's review moves to its repo's project (repoProject), so the threads it starts start there; one of no project's
 * repo stays where it is. Returns the review's project now.
 */
export async function settleProject(bb: BbPluginApi, store: AsyncStore, targetKey: string): Promise<string | undefined> {
  const review = await store.getReview(targetKey);
  if (!review || review.kind !== "pr" || !review.repo) return review?.projectId;
  const project = await repoProject(bb, review.repo);
  if (!project || project.id === review.projectId) return review.projectId;
  await store.exclusive(async (tx) => {
    const now = await tx.getReview(targetKey);
    if (now && now.projectId !== project.id) await tx.saveReview({ ...now, projectId: project.id });
  });
  return project.id;
}
