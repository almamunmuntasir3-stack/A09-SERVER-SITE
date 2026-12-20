import { createRemoteJWKSet, jwtVerify } from "jose";
import { config } from "./config.js";
import { getDb, userIdFilter, safeUser } from "./db.js";

/**
 * JWT verification for Better Auth tokens issued by the Next.js app.
 * Express contains NO Better Auth code — it only verifies signatures via JWKS.
 * The remote JWKS resolver is created ONCE at module scope so `jose` caches keys.
 */
let jwks = null;
function getJwks() {
  if (!config.authJwksUrl) return null;
  if (!jwks) jwks = createRemoteJWKSet(new URL(config.authJwksUrl));
  return jwks;
}

export async function verifyToken(token) {
  const resolver = getJwks();
  if (!resolver) throw new Error("AUTH_JWKS_URL_NOT_CONFIGURED");
  const opts = { algorithms: [config.authJwtAlgorithm] };
  if (config.authIssuer) opts.issuer = config.authIssuer;
  if (config.authAudience) opts.audience = config.authAudience;
  const { payload } = await jwtVerify(token, resolver, opts);
  return payload;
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
    const header = req.headers.authorization || "";
    if (!header.startsWith("Bearer ")) {
      return res.status(401).json({ success: false, message: "Authentication required" });
    }
    const token = header.slice(7).trim();
    if (!token) return res.status(401).json({ success: false, message: "Invalid token" });
    let payload;
    try {
      payload = await verifyToken(token);
    } catch {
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
