import { createRemoteJWKSet, jwtVerify } from "jose";
import { config } from "./config.js";
import { getDb, userIdFilter, safeUser } from "./db.js";

/**
 * JWT verification for Better Auth tokens issued by the Next.js app.
 * Express contains NO Better Auth code — it only verifies signatures via JWKS.
 * The remote JWKS resolver is created ONCE at module scope so `jose` caches keys.
 */
let remoteJwksSets = null;
let workingJwksIndex = -1; // index of the endpoint that last verified successfully
function getRemoteJwksSets() {
  if (!remoteJwksSets) {
    remoteJwksSets = config.authJwksUrls
      .map((u) => {
        try {
          return createRemoteJWKSet(new URL(u));
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  }
  return remoteJwksSets;
}

/** Endpoint/network problems mean "try the next JWKS candidate"; anything else
 * (bad signature, expired, wrong iss/aud/alg) is definitive for the token. */
function isEndpointProblem(err) {
  const msg = err?.message || "";
  const causeText = `${err?.cause?.code || ""} ${err?.cause?.message || ""}`;
  return (
    err?.code === "ERR_JWKS_NO_MATCHING_KEY" ||
    err?.code === "ERR_JWKS_TIMEOUT" ||
    /Expected 200 OK from the JSON Web Key Set/i.test(msg) ||
    /fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|timed? ?out/i.test(msg) ||
    /fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|timed? ?out/i.test(causeText)
  );
}

export async function verifyToken(token) {
  const sets = getRemoteJwksSets();
  if (!sets.length) {
    const err = new Error("No JWKS endpoint configured");
    err.code = "AUTH_NOT_CONFIGURED";
    throw err;
  }
  const opts = { algorithms: config.authJwtAlgorithms };
  if (config.authIssuer) opts.issuer = config.authIssuer;
  if (config.authAudience) opts.audience = config.authAudience;

  const order = sets.map((_, i) => i);
  if (workingJwksIndex >= 0) {
    order.splice(order.indexOf(workingJwksIndex), 1);
    order.unshift(workingJwksIndex);
  }
  let lastEndpointErr = null;
  let fetchedJwksOk = false; // at least one endpoint served a JWKS document
  for (const i of order) {
    try {
      const { payload } = await jwtVerify(token, sets[i], opts);
      workingJwksIndex = i;
      return payload;
    } catch (err) {
      if (err?.code === "ERR_JWKS_NO_MATCHING_KEY") {
        // The endpoint responded with a JWKS, just not this token's key.
        // Try remaining candidates; if none has the key, the token is invalid.
        fetchedJwksOk = true;
        lastEndpointErr = err;
        continue;
      }
      if (!isEndpointProblem(err)) throw err; // definitive token failure
      lastEndpointErr = err;
    }
  }
  if (fetchedJwksOk) throw lastEndpointErr; // definitive: unknown signing key -> 401
  const err = new Error("All JWKS endpoints unreachable");
  err.code = "AUTH_JWKS_UNREACHABLE";
  err.cause = lastEndpointErr;
  throw err;
}

export async function loadDbUser(userId) {
  const db = await getDb();
  // Better Auth mongo adapter: _id is ObjectId. Fall back to string _id.
  let user = await db.collection("user").findOne(userIdFilter(userId));
  if (!user) user = await db.collection("user").findOne({ _id: String(userId) });
  return user;
}

/** Verify Bearer JWT, attach req.auth {userId,payload} and req.dbUser (trusted MongoDB record). */
export async function authenticateJWT(req, res, next) {
  try {
    const match = /^Bearer\s+(.+)$/i.exec((req.headers.authorization || "").trim());
    if (!match) {
      return res.status(401).json({ success: false, message: "Authentication required" });
    }
    const token = match[1].trim();
    if (!token) return res.status(401).json({ success: false, message: "Invalid token" });
    let payload;
    try {
      payload = await verifyToken(token);
    } catch (err) {
      // Fail closed, but do not mask server misconfiguration as a bad token:
      // missing/unreachable JWKS is a deployment problem (500/503), while a
      // genuinely invalid/expired token stays 401. Reasons are logged without
      // ever logging the token itself.
      if (err.code === "AUTH_NOT_CONFIGURED") {
        console.error("[auth] JWKS not configured: set AUTH_JWKS_URL or FRONTEND_URL");
        return res.status(500).json({ success: false, message: "Authentication is not configured on the server" });
      }
      if (err.code === "AUTH_JWKS_UNREACHABLE") {
        console.error("[auth] JWKS unreachable:", err.cause?.code || err.cause?.message || "unknown");
        return res.status(503).json({ success: false, message: "Authentication service unavailable" });
      }
      console.error("[auth] token verification failed:", err.code || err.name, err.message);
      return res.status(401).json({ success: false, message: "Invalid or expired authentication token" });
    }
    if (!payload.sub) return res.status(401).json({ success: false, message: "Invalid authentication token" });
    const dbUser = await loadDbUser(payload.sub);
    if (!dbUser) return res.status(401).json({ success: false, message: "User not found" });
    req.auth = { userId: String(payload.sub), payload };
    req.dbUser = dbUser;
    req.user = safeUser(dbUser);
    next();
  } catch (err) {
    next(err);
  }
}

export function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.dbUser) return res.status(401).json({ success: false, message: "Authentication required" });
    const role = req.dbUser.role || "user";
    if (!roles.includes(role)) {
      return res.status(403).json({ success: false, message: "Forbidden: insufficient role" });
    }
    next();
  };
}

export const requireVendor = requireRole("vendor", "admin");
export const requireAdmin = requireRole("admin");

export function isPremium(user) {
  if (!user) return false;
  if (user.premium === true || user.isPremium === true) {
    const status = user.subscriptionStatus;
    // If a subscription status is recorded, only active/trialing keeps premium.
    if (status && !["active", "trialing"].includes(status) && user.stripeSubscriptionId) return false;
    if (user.subscriptionCurrentPeriodEnd && new Date(user.subscriptionCurrentPeriodEnd) < new Date() && status) return false;
    return true;
  }
  return false;
}
