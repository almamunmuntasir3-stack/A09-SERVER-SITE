import dotenv from "dotenv";
dotenv.config();

function parseOrigins(...values) {
  return values
    .flatMap((v) => String(v || "").split(","))
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

// FRONTEND_URL may be a comma-separated allowlist. CLIENT_URL is accepted as an
// alias/fallback (existing local .env files use it) and appended if not listed.
const frontendOrigins = parseOrigins(process.env.FRONTEND_URL, process.env.CLIENT_URL);

// DB_NAME is the canonical variable; MONGODB_DATABASE is kept as a legacy fallback.
const dbName = (process.env.DB_NAME || process.env.MONGODB_DATABASE || "pizzahub").trim();

// Better Auth JWT verification settings.
// - Issuer/audience are enforced ONLY when explicitly configured. Better Auth
//   JWT-plugin tokens carry no `aud` claim by default, so the previous
//   hardcoded default audience ("pizzahub-api") made jose reject valid tokens.
// - AUTH_JWT_ALGORITHM accepts a comma list; the frontend's stored keys are
//   Ed25519/EdDSA (see `jwks` collection), which stays the first/default alg.
// - JWKS endpoints: explicit AUTH_JWKS_URL wins; otherwise both known Better
//   Auth JWKS paths (/​.well-known/jwks.json and /api/auth/jwks) are derived
//   per configured frontend origin and tried in order.
const authJwtAlgorithms = (process.env.AUTH_JWT_ALGORITHM || "EdDSA,RS256,ES256")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const authJwksUrls = process.env.AUTH_JWKS_URL?.trim()
  ? [process.env.AUTH_JWKS_URL.trim()]
  : (frontendOrigins.length ? frontendOrigins : ["http://localhost:3000"]).flatMap((o) => [
      `${o}/.well-known/jwks.json`,
      `${o}/api/auth/jwks`,
    ]);

export const config = {
  port: Number(process.env.PORT || 8000),
  nodeEnv: process.env.NODE_ENV || "development",
  mongoUri: process.env.MONGODB_URI || "",
  mongoDb: dbName,
  dbName,
  // Primary frontend origin (used for Stripe success/cancel redirects).
  frontendUrl: frontendOrigins[0] || "http://localhost:3000",
  // All browser origins allowed by CORS.
  corsOrigins: frontendOrigins.length ? frontendOrigins : ["http://localhost:3000"],
  // Better Auth (Next.js) JWT verification — Express holds NO Better Auth secret.
  authIssuer: (process.env.AUTH_ISSUER || "").trim(),
  authAudience: (process.env.AUTH_AUDIENCE || "").trim(),
  authJwksUrl: authJwksUrls[0] || "",
  authJwksUrls,
  authJwtAlgorithm: authJwtAlgorithms[0],
  authJwtAlgorithms,
  stripeSecretKey: process.env.STRIPE_SECRET_KEY || "",
  // No hardcoded fallback: a missing STRIPE_PRICE_ID must fail loudly at checkout
  // instead of silently charging a stale/wrong price.
  stripePriceId: process.env.STRIPE_PRICE_ID || "",
  stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET || "",
  imgbbApiKey: process.env.IMGBB_API_KEY || "",
};

export const categories = [
  "Classic Pizzas",
  "Vegetarian Pizzas",
  "Meat Lovers",
  "Specialty / Gourmet Pizzas",
  "Sides & Appetizers",
  "Beverages & Desserts",
];
