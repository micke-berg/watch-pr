// Azure adapter: input validation, vote/build arithmetic, the web API mapping and the API client.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const az = require("../providers/azure.js");
const { createClient } = require("../providers/azure-api.js");

test("assertSafeId accepts numeric ids, rejects everything else", () => {
  az.assertSafeId(123);
  az.assertSafeId("42");
  assert.throws(() => az.assertSafeId("1; calc"));
  assert.throws(() => az.assertSafeId("abc"));
  assert.throws(() => az.assertSafeId(""));
});

test("assertSafeRepo accepts normal repo names", () => {
  az.assertSafeRepo("frontend-monorepo");
  az.assertSafeRepo("owner/repo");
  az.assertSafeRepo("My Repo.Name_1");
});

test("assertSafeRepo rejects shell metacharacters", () => {
  for (const bad of ["x;calc", "a && b", "a`b`", "a|b", "a$(x)", "a>b", 'a"b', "a\nb"]) {
    assert.throws(() => az.assertSafeRepo(bad), /invalid repository/, `should reject ${JSON.stringify(bad)}`);
  }
});

// tallyVotes: the approval/block arithmetic. The key case is that YOUR OWN approval counts —
// on a colleague's PR you reviewed, your vote is a real approval, so it must read 2/2 not 1/2.
test("tallyVotes: my own approval counts toward the bar", () => {
  const t = az.tallyVotes([{ name: "Me", vote: 10 }, { name: "Alex", vote: 10 }], "Me");
  assert.equal(t.approvals, 2);
  assert.deepEqual(t.approvalNames.sort(), ["Alex", "Me"]);
  assert.equal(t.changesRequested, false);
});

test("tallyVotes: containers never count; approved-with-suggestions (5) counts", () => {
  const t = az.tallyVotes([
    { name: "Team X", vote: 10, isContainer: true },
    { name: "Alex", vote: 5 },
  ], "Me");
  assert.equal(t.approvals, 1);
  assert.deepEqual(t.approvalNames, ["Alex"]);
});

test("tallyVotes: a blocking vote flags changes requested, but never your own", () => {
  const other = az.tallyVotes([{ name: "Alex", vote: -10 }], "Me");
  assert.equal(other.changesRequested, true);
  assert.deepEqual(other.blockerNames, ["Alex"]);
  const mine = az.tallyVotes([{ name: "Me", vote: -5 }], "Me");
  assert.equal(mine.changesRequested, false); // your own "waiting" is not someone waiting on you
});

// awaitingMyReview: Azure keeps you a reviewer after you vote, so the raw --reviewer list must
// be filtered to PRs where your vote is still 0 — otherwise a PR you approved sticks on the board.
test("awaitingMyReview: keep unreviewed PRs, drop the ones I've already voted on", () => {
  assert.equal(az.awaitingMyReview({ reviewers: [{ name: "Me", vote: 0 }, { name: "Alex", vote: 10 }] }, "Me"), true);
  assert.equal(az.awaitingMyReview({ reviewers: [{ name: "Me", vote: 10 }] }, "Me"), false); // approved -> not awaiting
  assert.equal(az.awaitingMyReview({ reviewers: [{ name: "Me", vote: -5 }] }, "Me"), false);  // waiting -> acted
  assert.equal(az.awaitingMyReview({ reviewers: [{ name: "Alex", vote: 0 }] }, "Me"), true);  // no entry -> keep (defensive)
});

test("combineBuildStatus: one red build makes the PR red, whichever policy it is", () => {
  const b = (status) => ({ name: "Build", status });
  assert.equal(az.combineBuildStatus([b("approved"), b("rejected")]), "rejected");
  assert.equal(az.combineBuildStatus([b("approved"), b("running")]), "running");
  assert.equal(az.combineBuildStatus([b("approved"), { name: "Comment requirements", status: "rejected" }]), "approved");
  assert.equal(az.combineBuildStatus([{ name: "Required reviewers", status: "approved" }]), "");
});

test("pickLogLines: real errors first, then the log's closing summary, without timestamps or colour codes", () => {
  const raw = [
    "2026-10-05T12:38:18.4727109Z ##[section]Starting: Check All",
    "2026-10-05T12:38:19.0000000Z \u001b[33mwarning\u001b[39m  'x' is defined but never used",
    "2026-10-05T12:38:20.0000000Z libs/a.tsx:2:36 - error TS6133: 'CSSProperties' is declared but its value is never read.",
    "2026-10-05T12:38:21.0000000Z Failed tasks:",
    "2026-10-05T12:38:22.0000000Z - card-module:build:production",
    "2026-10-05T12:38:23.0000000Z ##[error]Bash exited with code '1'.",
    "2026-10-05T12:38:24.0000000Z ##[section]Finishing: Check All",
  ];
  const lines = az.pickLogLines(raw, 20);
  assert.equal(lines[0], "libs/a.tsx:2:36 - error TS6133: 'CSSProperties' is declared but its value is never read.");
  assert.ok(lines.includes("- card-module:build:production"));
  assert.ok(lines.every((l) => !/^\d{4}-/.test(l) && !l.includes("\u001b") && !l.startsWith("##[section]")));
  assert.ok(!lines.slice(0, lines.indexOf("...")).some((l) => l.includes("exited with code"))); // the generic exit line is not an "error" anchor
});

test("reviewInboxFrom: PRs where I or one of my teams is asked, I have not voted, not drafts, not mine", () => {
  const team = { id: "t-fe", displayName: "[Online]\\Frontend Team", isContainer: true, vote: 0 };
  const other = { id: "t-be", displayName: "[Online]\\Backend Team", isContainer: true, vote: 0 };
  const me = (vote) => ({ id: "u-me", displayName: "Me", uniqueName: "me@corp.com", vote });
  const pr = (id, reviewers, extra) => Object.assign({ pullRequestId: id, title: "t" + id, repository: { name: "repo" }, createdBy: { displayName: "Alex" }, creationDate: "2026-10-0" + (id % 9) + "T00:00:00Z", reviewers }, extra);
  const out = az.reviewInboxFrom([
    pr(1, [team]),                                   // via my team -> in
    pr(2, [me(0)]),                                  // me directly, no vote -> in
    pr(3, [team, me(10)]),                           // I approved -> out
    pr(4, [other]),                                  // a team I'm not in -> out
    pr(5, [team], { isDraft: true }),                // draft -> out
    pr(6, [team], { createdBy: { displayName: "Me", uniqueName: "me@corp.com" } }), // my own -> out
  ], [{ id: "t-fe" }], "Me", "ME@corp.com");
  assert.deepEqual(out.map((p) => p.id), [1, 2]);
  assert.equal(out[0].via, "Frontend Team");
  assert.equal(out[1].via, "you");
});

// ── Web API mapping: the full Azure objects become the exact shapes the old `az --query` gave ──
test("mapShow keeps the decoder's fields and turns missing ones into null", () => {
  const s = az.mapShow({
    status: "active", mergeStatus: "succeeded", isDraft: true, creationDate: "2026-12-01T00:00:00Z", title: "t",
    sourceRefName: "refs/heads/a", targetRefName: "refs/heads/main", description: "dropped",
    reviewers: [{ displayName: "Alex", vote: 10, isContainer: false, uniqueName: "dropped" }, { displayName: "Team", vote: 0 }],
  });
  assert.deepEqual(s, {
    status: "active", mergeStatus: "succeeded", isDraft: true, createdAt: "2026-12-01T00:00:00Z", title: "t",
    sourceRef: "refs/heads/a", targetRef: "refs/heads/main",
    reviewers: [{ name: "Alex", vote: 10, isContainer: false }, { name: "Team", vote: 0, isContainer: null }],
  });
  assert.equal(az.mapShow({}).reviewers, null);
});

test("mapPolicies reads the policy type, status and build from each evaluation", () => {
  assert.deepEqual(az.mapPolicies([
    { configuration: { type: { displayName: "Build" } }, status: "rejected", context: { buildId: 7, buildDefinitionName: "fe-ci" } },
    { configuration: { type: { displayName: "Comment requirements" } }, status: "approved" },
  ]), [
    { name: "Build", status: "rejected", buildId: 7, pipeline: "fe-ci" },
    { name: "Comment requirements", status: "approved", buildId: null, pipeline: null },
  ]);
  assert.deepEqual(az.mapPolicies(undefined), []);
});

test("mapThreads keeps id, status and each comment's author, type, text and time", () => {
  assert.deepEqual(az.mapThreads([{ id: 1, status: "active", comments: [{ author: { displayName: "Alex" }, commentType: "text", content: "hi", lastUpdatedDate: "d", id: 9 }] }, { id: 2 }]), [
    { id: 1, status: "active", comments: [{ author: "Alex", type: "text", content: "hi", updated: "d" }] },
    { id: 2, status: null, comments: null },
  ]);
});

test("mapPrRows gives id, repo and date, plus reviewer votes when asked", () => {
  const prs = [{ pullRequestId: 5, repository: { name: "fe" }, creationDate: "d", reviewers: [{ displayName: "Me", vote: 0, id: "x" }] }];
  assert.deepEqual(az.mapPrRows(prs), [{ id: 5, repo: "fe", createdAt: "d" }]);
  assert.deepEqual(az.mapPrRows(prs, true), [{ id: 5, repo: "fe", createdAt: "d", reviewers: [{ name: "Me", vote: 0 }] }]);
});

// ── The API client: token caching, the one retry, read-only, and the token kept out of errors ──
function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init: init || {} });
    const { status = 200, body = {} } = handler(url, calls.length) || {};
    return { status, ok: status >= 200 && status < 300, json: async () => body, headers: { get: () => null } };
  };
  fn.calls = calls;
  return fn;
}
const SECRET = "eyJ-test-token";

test("client: one token for many requests, renewed only near expiry", async () => {
  let now = 0, tokens = 0;
  const fetch = fakeFetch(() => ({ body: { ok: 1 } }));
  const c = createClient({ fetch, organization: "https://dev.azure.com/o", project: "P", now: () => now,
    getToken: async () => { tokens++; return { token: SECRET + tokens, expiresAt: 60 * 60 * 1000 }; } });
  await Promise.all([c.get("/a"), c.get("/b"), c.get("/c")]);
  assert.equal(tokens, 1, "parallel requests share one token request");
  now = 50 * 60 * 1000; await c.get("/d");
  assert.equal(tokens, 1, "still valid 10 minutes before expiry");
  now = 56 * 60 * 1000; await c.get("/e");
  assert.equal(tokens, 2, "renewed inside the last 5 minutes");
});

test("client: a 401 or a 203 sign-in page renews the token once and retries", async () => {
  for (const stale of [401, 203]) {
    let tokens = 0;
    const fetch = fakeFetch((url, n) => (n === 1 ? { status: stale } : { body: { v: 1 } }));
    const c = createClient({ fetch, organization: "https://x", project: "P", getToken: async () => ({ token: SECRET + ++tokens, expiresAt: Date.now() + 3600e3 }) });
    assert.deepEqual(await c.get("/a"), { v: 1 });
    assert.equal(tokens, 2);
    assert.equal(fetch.calls.length, 2);
  }
});

test("client: a failure names the status and path, never the token, and every request is a GET", async () => {
  const fetch = fakeFetch(() => ({ status: 500 }));
  const c = createClient({ fetch, organization: "https://x", project: "P", getToken: async () => ({ token: SECRET, expiresAt: Date.now() + 3600e3 }) });
  await assert.rejects(c.get("/_apis/thing?x=1"), (e) => /500/.test(e.message) && /\/_apis\/thing/.test(e.message) && !e.message.includes(SECRET));
  for (const call of fetch.calls) assert.ok(!call.init.method || call.init.method === "GET");
});

test("decodePr through a fake API: one failing PR rejects on its own, the token stays out of the error", async () => {
  const fetch = fakeFetch((url) => {
    if (url.includes("/_apis/projects/")) return { body: { id: "proj-guid" } };
    if (url.includes("/pullrequests/2?") || url.includes("/pullRequests/2/")) return { status: 404 };
    if (url.includes("/policy/evaluations")) return { body: { value: [{ configuration: { type: { displayName: "Build" } }, status: "approved", context: { buildId: 3 } }] } };
    if (url.includes("/threads")) return { body: { value: [{ id: 1, status: "active", comments: [{ author: { displayName: "Alex" }, commentType: "text", content: "fix this" }] }] } };
    return { body: { status: "active", title: "One", isDraft: false, sourceRefName: "refs/heads/TIP-1-x", reviewers: [{ displayName: "Alex", vote: 10 }] } };
  });
  az.setApiClient(createClient({ fetch, organization: "https://x", project: "P", getToken: async () => ({ token: SECRET, expiresAt: Date.now() + 3600e3 }) }));
  try {
    const d = await az.decodePr(1, "fe");
    assert.equal(d.title, "One");
    assert.equal(d.ci, "passed");
    assert.equal(d.approvals, 1);
    assert.equal(d.openComments, 1);
    assert.ok(fetch.calls.some((c) => c.url.includes(encodeURIComponent("vstfs:///CodeReview/CodeReviewId/proj-guid/1"))));
    await assert.rejects(az.decodePr(2, "fe"), (e) => /404/.test(e.message) && !e.message.includes(SECRET));
  } finally {
    az.setApiClient(createClient());
  }
});
