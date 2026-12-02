import path from "node:path";
import { hasFullMiningPlayback } from "./service";
import { runMusicRequest } from "./request-context";
import { accountServiceUrl } from "@/src/lib/account-service";
import { openCatalogFile, privateCatalogRoot } from "./mining-files";
import type { MiningMaster } from "./mining-jobs";

type Audience = "public" | "playback-authorized";
type MasterGrant = {
  version: 1;
  trackId: string;
  sourceSha256: string;
  frames: number;
  rights: "owned" | "licensed" | "synthetic";
  licenseRef: string;
  audience: Audience;
  validUntil: string;
  permissions: { render: true; deliver: true; cacheSeconds: number };
};

const grantFields = new Set(["version", "trackId", "sourceSha256", "frames", "rights", "licenseRef", "audience", "validUntil", "permissions"]);
const permissionFields = new Set(["render", "deliver", "cacheSeconds"]);

function unavailable() {
  // Do not reveal which track, account, or contract validation failed.
  return new Error("Mining master unavailable");
}

async function readMasterGrant(id: string) {
  if (!/^[0-9]{1,20}$/.test(id)) throw unavailable();
  const root = await privateCatalogRoot(process.env.MINING_MASTER_DIR);
  const file = await openCatalogFile(path.join(root, id + ".json"));
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size < 1 || info.size > 4096) throw unavailable();
    const data = Buffer.alloc(info.size);
    if ((await file.read(data, 0, data.length, 0)).bytesRead !== data.length) throw unavailable();
    const grant: MasterGrant = JSON.parse(data.toString("utf8"));
    // Reject unsupported limits (e.g. an individual account or territory list)
    // instead of silently interpreting a narrower license as a broad grant.
    if (!grant || Object.keys(grant).some(k => !grantFields.has(k)) || grant.version !== 1 ||
        grant.trackId !== id || typeof grant.sourceSha256 !== "string" || !/^[0-9a-f]{64}$/.test(grant.sourceSha256) ||
        !Number.isSafeInteger(grant.frames) || grant.frames < 1 || grant.frames > 48000 * 480 ||
        !["owned", "licensed", "synthetic"].includes(grant.rights) ||
        typeof grant.licenseRef !== "string" || !grant.licenseRef.trim() || grant.licenseRef.length > 512 ||
        !["public", "playback-authorized"].includes(grant.audience) ||
        typeof grant.validUntil !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(grant.validUntil) ||
        !(Date.parse(grant.validUntil) > Date.now()) ||
        !grant.permissions || Object.keys(grant.permissions).some(k => !permissionFields.has(k)) ||
        grant.permissions.render !== true || grant.permissions.deliver !== true ||
        !Number.isSafeInteger(grant.permissions.cacheSeconds) ||
        grant.permissions.cacheSeconds < 1 || grant.permissions.cacheSeconds > 86400) throw unavailable();
    // Include the exact operator document in the recheck so replacing even a
    // narrower grant during the queue or render requires fresh authorization.
    return { root, grant, document: data.toString("utf8") };
  } finally {
    await file.close();
  }
}

async function checkAudience(audience: Audience, request: Request) {
  if (audience === "public") return Infinity;
  const cookie = request.headers.get("cookie");
  if (!cookie) throw unavailable();
  // This existing read-only endpoint is also usable by a native media request.
  // It verifies the current cookie without rotating it. A bearer entitlement or
  // a client-supplied user ID cannot authorize a cookie-only subsequent seek.
  const response = await fetch(accountServiceUrl(["auth", "session"]), {
    method: "GET", headers: { cookie }, redirect: "error", cache: "no-store",
    signal: AbortSignal.any([request.signal, AbortSignal.timeout(5000)])
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw unavailable();
  }
  const snapshot = await response.json();
  const entitlement = snapshot?.data?.playbackAuthorization;
  if (snapshot?.code !== 0 || entitlement?.enabled !== true ||
      (entitlement.status !== undefined && entitlement.status !== "active")) throw unavailable();
  if (entitlement.expiresAt == null) return Infinity;
  if (typeof entitlement.expiresAt !== "string") throw unavailable();
  const expiresAt = Date.parse(entitlement.expiresAt);
  if (!(expiresAt > Date.now())) throw unavailable();
  return expiresAt;
}

// Only non-secret grant data is captured by the worker's asynchronous checks.
function recheckGrant(id: string, root: string, document: string) {
  return async () => {
    try {
      const current = await readMasterGrant(id);
      return current.root === root && current.document === document;
    } catch {
      return false;
    }
  };
}

export async function authorizeMaster(request: Request, id: string) {
  const { root, grant, document } = await readMasterGrant(id);
  const memberUntil = await checkAudience(grant.audience, request);
  if (grant.audience === "playback-authorized" &&
      !await runMusicRequest(request, () => hasFullMiningPlayback(id))) throw unavailable();
  const sourcePath = path.join(root, grant.sourceSha256 + ".wav");
  const source = await openCatalogFile(sourcePath);
  try {
    const info = await source.stat();
    const pcmBytes = grant.frames * 4;
    if (!info.isFile() || info.size < pcmBytes + 44 || info.size > pcmBytes + 1024 * 1024) throw unavailable();
  } finally {
    await source.close();
  }
  const master: MiningMaster = {
    path: sourcePath, sourceSha256: grant.sourceSha256, frames: grant.frames,
    retainUntilMs: Math.min(Date.parse(grant.validUntil), Date.now() + grant.permissions.cacheSeconds * 1000)
  };
  const deliverUntil = Math.min(Date.parse(grant.validUntil), memberUntil);
  return { master, audience: grant.audience, deliverUntil, recheck: recheckGrant(id, root, document) };
}
