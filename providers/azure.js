// providers/azure.js — the Azure DevOps provider adapter for watch-pr.
//
// Owns everything host-specific: the Azure DevOps web API (via azure-api.js, which uses
// `az` only for a sign-in token), and decoding Azure's votes / build
// policy / comment threads into the neutral provider contract that the core
// (check.js) consumes. The core never learns it is talking to Azure — it only sees
// the decoded shape below. Read-only against Azure: the only writes in the whole
// system are to the local state file, and those live in core.
//
// Provider interface (the neutral seam — see the handover's data contract):
//   me                 identity string; your own comments never count as a blocker
//   prUrl(repo, id)    web URL for a PR
//   decodePr(id, repo) the neutral decoded shape (prStatus, ci, approvals, threads, …)
//   listMyOpenPrs()          optional: [{id,repo,createdAt}] of your open PRs (config.watchMine)
//   listReviewRequestedPrs() optional: [{id,repo,createdAt}] awaiting your review (config.watchReviewRequests)

const config = require("../config.js");
const { createClient } = require("./azure-api.js");

let api = createClient();
const ME = config.me; // your own comments are not "a reviewer waiting on you"

// Azure DevOps web URL for a PR. Repo-aware, so the watcher works across repositories
// (the per-PR `repository` field), not just the configured default.
function prUrl(repo, id) {
  return `${config.organization}/${config.project}/_git/${repo || config.defaultRepository}/pullrequest/${id}`;
}

// Tests swap in a client with a fake fetch and token.
function setApiClient(client) { api = client; }

// The web API answers with full objects; these keep only the fields the decoder reads, in the
// exact shape the old `az --query` projections returned (missing fields become null), so the
// decoding below did not have to change. Pure, exported for tests.
const nul = (v) => (v === undefined ? null : v);
function mapShow(pr) {
  if (!pr) return null;
  return {
    status: nul(pr.status), mergeStatus: nul(pr.mergeStatus), isDraft: nul(pr.isDraft),
    createdAt: nul(pr.creationDate), title: nul(pr.title),
    sourceRef: nul(pr.sourceRefName), targetRef: nul(pr.targetRefName),
    reviewers: pr.reviewers ? pr.reviewers.map((r) => ({ name: nul(r.displayName), vote: nul(r.vote), isContainer: nul(r.isContainer) })) : null,
  };
}
function mapPolicies(evaluations) {
  return (evaluations || []).map((e) => ({
    name: nul(e.configuration && e.configuration.type && e.configuration.type.displayName),
    status: nul(e.status),
    buildId: nul(e.context && e.context.buildId),
    pipeline: nul(e.context && e.context.buildDefinitionName),
  }));
}
function mapThreads(threads) {
  return (threads || []).map((t) => ({
    id: nul(t.id), status: nul(t.status),
    comments: t.comments ? t.comments.map((c) => ({ author: nul(c.author && c.author.displayName), type: nul(c.commentType), content: nul(c.content), updated: nul(c.lastUpdatedDate) })) : null,
  }));
}
function mapPrRows(prs, withReviewers) {
  return (prs || []).map((p) => {
    const row = { id: nul(p.pullRequestId), repo: nul(p.repository && p.repository.name), createdAt: nul(p.creationDate) };
    if (withReviewers) row.reviewers = p.reviewers ? p.reviewers.map((r) => ({ name: nul(r.displayName), vote: nul(r.vote) })) : null;
    return row;
  });
}

// id and repository end up in URL paths. Validate them against a strict whitelist first — this
// is the trust boundary for untrusted input (e.g. a CSRF POST to /watch?repo=...); the values
// are also URL-encoded. project comes from local (trusted) config.
function assertSafeId(id) {
  if (!/^\d+$/.test(String(id))) throw new Error("PR id must be numeric");
}
function assertSafeRepo(repo) {
  if (!/^[A-Za-z0-9._/ -]+$/.test(String(repo))) throw new Error("invalid repository name");
}

// Decode Azure's reviewer votes into the neutral approval / block shape. Pure and exported so
// the vote arithmetic is unit-tested without touching `az`. Azure votes: 10 = approved, 5 =
// approved with suggestions, 0 = no vote, -5 = waiting for author, -10 = rejected. A container
// reviewer is a team/group, not a person, and never counts. Crucially your OWN approval counts
// toward the bar — on a PR you reviewed, your vote is a real approval — which is why a colleague's
// PR you approved reads 2/2, not 1/2. Your own -5/-10 is dropped from the blockers, though: your
// own "waiting"/"rejected" is not "someone else is waiting on you".
function tallyVotes(reviewers, me) {
  const people = (reviewers || []).filter((r) => !r.isContainer);
  const approvers = people.filter((r) => r.vote === 10 || r.vote === 5);
  const blockers = people.filter((r) => (r.vote === -5 || r.vote === -10) && (!me || r.name !== me));
  return {
    approvals: approvers.length,
    approvalNames: approvers.map((r) => r.name),
    changesRequested: blockers.length > 0,
    blockerNames: blockers.map((r) => r.name),
  };
}

// True while a PR is still awaiting MY review — I'm a reviewer but my vote is still 0. Azure keeps
// you in a PR's reviewer set after you vote (unlike GitHub, which drops the review request the
// moment you review), so the raw `--reviewer` listing includes PRs you've already voted on. This
// is the filter that makes "awaiting my review" mean what it says, and lets the core clear the
// reviewer card the moment you vote. No reviewer entry at all defaults to true (never silently
// drop a review request). Pure and exported for unit tests.
function awaitingMyReview(row, me) {
  const mine = (row.reviewers || []).find((r) => r.name === me);
  return !mine || !mine.vote; // no entry, or vote 0 = not yet reviewed
}

// Fresh read of one PR from Azure. Returns decoded primitives + the human comment threads.
async function decodePr(id, repo) {
  const repository = repo || config.defaultRepository;
  assertSafeId(id);
  assertSafeRepo(repository);
  const artifactId = `vstfs:///CodeReview/CodeReviewId/${await api.projectId()}/${id}`;
  const [show, policies, threads] = await Promise.all([
    api.get(api.projectPath(`git/pullrequests/${id}?api-version=7.1`)).then(mapShow),
    api.get(api.projectPath(`policy/evaluations?artifactId=${encodeURIComponent(artifactId)}&api-version=7.1-preview.1`)).then((r) => mapPolicies(r.value)),
    api.get(api.projectPath(`git/repositories/${encodeURIComponent(repository)}/pullRequests/${id}/threads?api-version=7.1`)).then((r) => mapThreads(r.value)),
  ]);

  const reviewers = (show && show.reviewers) || [];
  const { approvals, approvalNames, changesRequested, blockerNames } = tallyVotes(reviewers, ME);

  const buildRaw = combineBuildStatus(policies); // queued|running|approved|rejected|notApplicable|""
  const failedBuilds = (policies || [])
    .filter((p) => p.name === "Build" && p.status === "rejected" && p.buildId)
    .map((p) => ({ buildId: p.buildId, pipeline: p.pipeline || "" }));
  const ci = ({ approved: "passed", rejected: "failed", queued: "queued", running: "running" })[buildRaw] || "none";

  // human discussion threads only (drop system/auto threads)
  const humanThreads = (threads || []).filter((t) => (t.comments || []).some((c) => c.type === "text"));
  const threadInfo = humanThreads.map((t) => {
    const textComments = (t.comments || []).filter((c) => c.type === "text");
    const last = textComments[textComments.length - 1] || {};
    const maxUpdated = (t.comments || []).reduce((m, c) => (c.updated && c.updated > m ? c.updated : m), "");
    return {
      id: String(t.id),
      unresolved: t.status === "active",
      author: last.author || "",
      gist: (last.content || "").replace(/\s+/g, " ").slice(0, 140),
      updated: maxUpdated,
    };
  });

  const openComments = threadInfo.filter((t) => t.unresolved).length;
  const prStatus = (show && show.status) || "active";
  const mergeStatus = (show && show.mergeStatus) || "";
  const isDraft = !!(show && show.isDraft);
  const createdAt = (show && show.createdAt) || "";
  const title = (show && show.title) || "";
  const branch = ((show && show.sourceRef) || "").replace(/^refs\/heads\//, "");
  const target = ((show && show.targetRef) || "").replace(/^refs\/heads\//, "");
  const ci_passed = ci === "passed";
  // a draft or an outstanding "changes requested" is never "ready to merge"
  const ready = !isDraft && !changesRequested && approvals >= 1 && ci_passed && openComments === 0;

  return {
    prStatus, mergeStatus, mergeable: mergeStatus === "succeeded",
    isDraft, createdAt, title, branch, target,
    buildRaw, ci,
    approvals, approvalNames,
    changesRequested, blockerNames,
    openComments, threads: threadInfo, ready, failedBuilds,
  };
}

// A PR can have several build validations. One red build makes the PR red, so the worst
// status wins: rejected > running > queued > approved. Pure, exported for tests.
function combineBuildStatus(policies) {
  const statuses = (policies || []).filter((p) => p.name === "Build").map((p) => p.status);
  if (!statuses.length) return "";
  for (const s of ["rejected", "running", "queued", "approved"]) if (statuses.includes(s)) return s;
  return statuses[0];
}

// Pick the log lines a human needs to see why a build failed. Real errors (compiler, test
// runner, package manager) come first, then the tail of the log, because that is where
// runners print their summary ("Failed tasks: ..."). Timestamps and colour codes are
// stripped. Pure, exported for tests.
const ERROR_PATTERNS = [
  /error TS\d+/,
  /^\s*FAIL\s/,
  /npm ERR!|ERR_PNPM|ELIFECYCLE/,
  /^\s*\d+:\d+\s+error\s/,
  /^\s*(✖|×)\s/,
  /##\[error\](?!.*exited with code)/,
  /\bError:/,
];
function cleanLogLine(line) {
  return String(line)
    .replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z ?/, "")
    .replace(/\u001b\[[0-9;]*m/g, "")
    .replace(/\[[0-9;]*m/g, "")
    .replace(/\s+$/, "");
}
function pickLogLines(rawLines, max) {
  max = max || 20;
  const lines = (rawLines || []).map(cleanLogLine);
  const errors = [];
  for (const re of ERROR_PATTERNS) {
    for (const l of lines) if (re.test(l) && !errors.includes(l.trim())) errors.push(l.trim());
    if (errors.length >= 6) break;
  }
  const head = errors.slice(0, 6);
  const tail = lines.filter((l) => l.trim() && !/^##\[section\]/.test(l)).slice(-(max - head.length));
  const cut = (l) => (l.length > 240 ? l.slice(0, 240) + " …" : l);
  return (head.length ? head.concat(["..."], tail) : tail).map(cut);
}

// Why did CI fail: for the first rejected build, the failing step, the errors the pipeline
// reported, and the relevant log lines. Read-only. Takes the decoded PR so the policies
// are not fetched twice.
async function ciFailureDetails(id, repo, decoded) {
  const failed = (decoded && decoded.failedBuilds) || [];
  if (!failed.length) throw new Error("no failed build on this PR");
  const { buildId, pipeline } = failed[0];
  assertSafeId(buildId);
  const timeline = await api.get(api.projectPath(`build/builds/${buildId}/timeline?api-version=7.1`));
  const records = ((timeline && timeline.records) || []).filter((r) => r.result === "failed");
  const step = records.find((r) => r.type === "Task" && r.log) || records.find((r) => r.log) || records[0] || {};
  let logLines = [];
  if (step.log && step.log.id) {
    assertSafeId(step.log.id);
    const log = await api.get(api.projectPath(`build/builds/${buildId}/logs/${step.log.id}?api-version=7.1`));
    logLines = pickLogLines((log && log.value) || [], 20);
  }
  return {
    buildId,
    pipeline,
    step: step.name || "(unknown step)",
    issues: (step.issues || []).filter((i) => i.type === "error").map((i) => String(i.message || "").split(/\r?\n/)[0].slice(0, 300)).filter(Boolean),
    logLines,
    buildUrl: `${config.organization}/${config.project}/_build/results?buildId=${buildId}&view=logs`,
  };
}

// Every active PR waiting for MY review: I am a reviewer myself, or a team I belong to is,
// and I have not voted yet. Drafts and my own PRs are left out. Unlike
// listReviewRequestedPrs this also sees team reviewers, which is how most requests arrive.
async function listReviewInbox() {
  if (!ME) throw new Error("config.me must be set to your Azure display name");
  const [teams, prs] = await Promise.all([
    api.get(`/_apis/projects/${encodeURIComponent(api.project)}/teams?$mine=true&$top=500&api-version=7.1-preview.3`),
    api.get(api.projectPath("git/pullrequests?searchCriteria.status=active&$top=1000&api-version=7.1")),
  ]);
  return reviewInboxFrom((prs && prs.value) || [], (teams && teams.value) || [], ME, config.meUniqueName);
}

// Pure filter behind listReviewInbox, exported for tests.
function reviewInboxFrom(prs, myTeams, me, meUniqueName) {
  const isMe = (r) => meUniqueName
    ? String(r.uniqueName || "").toLowerCase() === String(meUniqueName).toLowerCase()
    : r.displayName === me;
  const teamName = (r) => String(r.displayName || "").replace(/^\[[^\]]*\]\\/, "");
  const teamIds = new Set((myTeams || []).map((t) => t.id));
  const out = [];
  for (const p of prs || []) {
    const reviewers = p.reviewers || [];
    if (p.isDraft || isMe(p.createdBy || {})) continue;
    const mine = reviewers.find(isMe);
    if (mine && mine.vote) continue; // already voted
    const viaTeams = reviewers.filter((r) => r.isContainer && teamIds.has(r.id));
    if (!mine && !viaTeams.length) continue;
    const repo = (p.repository && p.repository.name) || "";
    out.push({
      id: p.pullRequestId,
      repo,
      title: p.title || "",
      author: (p.createdBy && p.createdBy.displayName) || "",
      url: prUrl(repo, p.pullRequestId),
      createdAt: p.creationDate || "",
      sourceBranch: (p.sourceRefName || "").replace(/^refs\/heads\//, ""),
      targetBranch: (p.targetRefName || "").replace(/^refs\/heads\//, ""),
      via: mine ? "you" : viaTeams.map(teamName).join(", "),
      teamVotes: viaTeams.filter((t) => t.vote).map((t) => ({ team: teamName(t), vote: t.vote })),
    });
  }
  return out.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
}

// Optional: every open PR I authored, as [{ id, repo, createdAt }] — powers "watch all my
// PRs" (config.watchMine) with zero manual registration. createdAt lets the core skip stale
// PRs before paying for a per-PR decode.
async function listMyOpenPrs() {
  return rowsToPrs(mapPrRows(await listByIdentity("creator")));
}

// Optional: every open PR still awaiting MY review, as [{ id, repo, createdAt }] — powers "watch
// PRs awaiting my review" (config.watchReviewRequests). Unlike GitHub, Azure does NOT drop you
// from a PR's reviewer set when you vote — you stay a reviewer with your vote recorded — so the
// raw `--reviewer` listing keeps returning PRs you've already reviewed. We pull each PR's reviewer
// votes and keep only the ones where my vote is still 0; that is what lets the core clear the
// reviewer card once I act. Identity is compared in JS (like decodePr), never in the query.
async function listReviewRequestedPrs() {
  if (!ME) throw new Error("config.me must be set to your Azure display name to use reviewer auto-discovery");
  const rows = mapPrRows(await listByIdentity("reviewer"), true);
  return rowsToPrs(rows.filter((r) => awaitingMyReview(r, ME)));
}

// List active PRs filtered by my identity in the given role ("creator" or "reviewer"). The
// identity is the signed-in account's id (the token's owner), the same account az resolved
// from `me` before; `me` is still required because the vote and comment checks compare names.
async function listByIdentity(role) {
  if (!ME) throw new Error(`config.me must be set to your Azure display name to use ${role} auto-discovery`);
  const body = await api.get(api.projectPath(`git/pullrequests?searchCriteria.${role}Id=${await api.myId()}&searchCriteria.status=active&$top=1000&api-version=7.1`));
  return (body && body.value) || [];
}

// Shared shaping for the two list calls → the neutral [{ id, repo, createdAt }] contract.
function rowsToPrs(rows) {
  return (rows || []).map((r) => ({ id: r.id, repo: r.repo || "", createdAt: r.createdAt || "" })).filter((r) => r.repo);
}

module.exports = { me: ME, prUrl, decodePr, listMyOpenPrs, listReviewRequestedPrs, listReviewInbox, ciFailureDetails, assertSafeId, assertSafeRepo, tallyVotes, awaitingMyReview, combineBuildStatus, pickLogLines, reviewInboxFrom, mapShow, mapPolicies, mapThreads, mapPrRows, setApiClient };
