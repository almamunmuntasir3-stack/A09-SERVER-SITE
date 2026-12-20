import dotenv from "dotenv";
dotenv.config();

export const config = {
  port: Number(process.env.PORT || 8000),
  nodeEnv: process.env.NODE_ENV || "development",
  mongoUri: process.env.MONGODB_URI || "",
  mongoDb: process.env.MONGODB_DATABASE || "pizzahub",
  frontendUrl: (process.env.FRONTEND_URL || "http://localhost:3000").replace(/\/$/, ""),
  // Better Auth (Next.js) JWT verification — Express holds NO Better Auth secret.
  authIssuer: process.env.AUTH_ISSUER || "",
  authAudience: process.env.AUTH_AUDIENCE || "pizzahub-api",
  authJwksUrl: process.env.AUTH_JWKS_URL || "",
  authJwtAlgorithm: process.env.AUTH_JWT_ALGORITHM || "EdDSA",
  stripeSecretKey: process.env.STRIPE_SECRET_KEY || "",
  stripePriceId: process.env.STRIPE_PRICE_ID || "price_1UmEbC2OqoijypTXMLY5eWPq",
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
