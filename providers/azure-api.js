// providers/azure-api.js — read-only Azure DevOps web API client for the azure provider.
//
// Why it exists: every `az` call starts its own Python process (seconds and ~100 MB each),
// and a check makes 3 per PR plus the discovery lists, all at once. Here Node asks Azure
// directly with fetch. `az` is used for one thing only: a sign-in token, which is kept in
// memory until shortly before it expires (about an hour). The token never leaves this
// module: not to disk, logs, errors or responses.
//
// The token must come from the tenant (Azure directory) the organization lives in, which
// may not be the default `az` tenant. The org names its tenant in the X-VSS-ResourceTenant
// header of an unauthenticated request, so it is looked up once instead of configured.

const { exec } = require("child_process");
const config = require("../config.js");

const DEVOPS_RESOURCE = "499b84ac-1321-427f-aa17-267ca6975798"; // Azure DevOps' fixed app id
const REFRESH_MARGIN_MS = 5 * 60 * 1000;                         // renew this long before expiry
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The org's tenant id, from the header Azure DevOps sends to anyone (no sign-in needed).
async function orgTenant(fetchImpl, org) {
  const res = await fetchImpl(`${org}/_apis/connectionData`, { redirect: "manual" });
  const tenant = res.headers.get("x-vss-resourcetenant");
  if (!tenant || !GUID.test(tenant)) throw new Error(`could not find the Azure tenant for ${org}`);
  return tenant;
}

// One `az` run for a token. The command line is built only from constants and a checked GUID.
function azToken(tenant) {
  if (!GUID.test(tenant)) return Promise.reject(new Error("invalid tenant id"));
  return new Promise((resolve, reject) => {
    exec(`"${config.azCliPath}" account get-access-token --resource ${DEVOPS_RESOURCE} --tenant ${tenant} -o json`,
      { windowsHide: true, timeout: 120 * 1000 }, (err, stdout, stderr) => {
        if (err) return reject(new Error("az could not get a token: " + ((stderr || "").trim() || err.message)));
        try {
          const t = JSON.parse(stdout);
          resolve({ token: t.accessToken, expiresAt: Number(t.expires_on) * 1000 });
        } catch (e) { reject(new Error("az returned an unreadable token response")); }
      });
  });
}

// A client with its own token cache. fetchImpl and getToken are injectable for tests.
function createClient(opts) {
  const o = opts || {};
  const fetchImpl = o.fetch || globalThis.fetch;
  const org = o.organization || config.organization;
  const project = o.project || config.project;
  const getToken = o.getToken || (async () => azToken(await orgTenant(fetchImpl, org)));
  const now = o.now || Date.now;

  let cached = null;   // { token, expiresAt }
  let pending = null;  // one token request shared by every caller that needs it at once
  const lookups = {};  // memoised one-time lookups (my id, project id)

  async function token(force) {
    if (!force && cached && now() < cached.expiresAt - REFRESH_MARGIN_MS) return cached.token;
    if (!pending) {
      pending = getToken().then((t) => { cached = t; return t.token; }).finally(() => { pending = null; });
    }
    return pending;
  }

  // GET a path under the org ("/_apis/...") or the project ("_apis/..." via projectPath).
  // A 401, or a 203 (Azure's sign-in page), means the token is stale: renew once and retry.
  async function get(pathAndQuery) {
    const url = org + pathAndQuery;
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await fetchImpl(url, { headers: { Authorization: "Bearer " + (await token(attempt > 0)), Accept: "application/json" } });
      if ((res.status === 401 || res.status === 203) && attempt === 0) { cached = null; continue; }
      if (!res.ok || res.status === 203) throw new Error(`Azure DevOps answered ${res.status} for ${pathAndQuery.split("?")[0]}`);
      return res.json();
    }
  }

  const projectPath = (rest) => `/${encodeURIComponent(project)}/_apis/${rest}`;

  function once(key, fn) {
    if (!lookups[key]) lookups[key] = fn().catch((e) => { delete lookups[key]; throw e; });
    return lookups[key];
  }
  const myId = () => once("me", async () => (await get("/_apis/connectionData")).authenticatedUser.id);
  const projectId = () => once("project", async () => (await get(`/_apis/projects/${encodeURIComponent(project)}?api-version=7.1`)).id);

  return { get, projectPath, myId, projectId, project };
}

module.exports = { createClient, orgTenant, DEVOPS_RESOURCE };
