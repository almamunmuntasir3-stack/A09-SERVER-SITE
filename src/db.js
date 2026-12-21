import { MongoClient, ObjectId } from "mongodb";
import { config } from "./config.js";

/**
 * Process-local MongoClient singleton for the Express runtime.
 *
 * Root-cause fix for MongoTopologyClosedError: there is exactly ONE client
 * promise per process, it is never closed per-request, and a failed connect
 * clears its own cached promise so the next call can retry cleanly.
 * The client is closed only once during graceful process shutdown (index.js).
 */
let clientPromise = null;
let clientInstance = null;

export function getClient() {
  if (!config.mongoUri) throw new Error("MONGODB_URI is not configured");
  if (!clientPromise) {
    const client = new MongoClient(config.mongoUri, {
      maxPoolSize: 10,
      minPoolSize: 0,
      maxConnecting: 2,
      serverSelectionTimeoutMS: 10000,
    });
    clientInstance = client;
    clientPromise = client.connect().catch((err) => {
      // Do not leave a permanently rejected promise cached, and do not reuse
      // the failed client. Only clear if this promise is still the cached one.
      const failed = clientPromise;
      if (clientPromise === failed) {
        clientPromise = null;
        clientInstance = null;
      }
      client.close().catch(() => {});
      throw err;
    });
  }
  return clientPromise;
}

export async function getDb() {
  const client = await getClient();
  return client.db(config.mongoDb);
}

export async function closeDb() {
  if (clientInstance) {
    const c = clientInstance;
    clientInstance = null;
    clientPromise = null;
    await c.close().catch(() => {});
  }
}

export { ObjectId };

export function toId(val) {
  if (!val) return val;
  if (val instanceof ObjectId) return val;
  try {
    return new ObjectId(String(val));
  } catch {
    return val;
  }
}

/** Better Auth (mongodbAdapter) stores user _id as ObjectId; sub claim is its string form. */
export function userIdFilter(id) {
  const oid = toId(id);
  return oid && String(oid) === String(id) ? { _id: oid } : { _id: String(id) };
}

export async function ensureIndexes(db) {
  const jobs = [
    db.collection("products").createIndex({ vendorId: 1, createdAt: -1 }),
    db.collection("products").createIndex({ status: 1, category: 1 }),
    db.collection("products").createIndex({ name: "text", description: "text" }),
    db.collection("orders").createIndex({ customerId: 1, createdAt: -1 }),
    db.collection("orders").createIndex({ vendorId: 1, createdAt: -1 }),
    db.collection("orders").createIndex({ status: 1 }),
    db.collection("payments").createIndex({ checkoutSessionId: 1 }, { unique: true, sparse: true }),
    db.collection("payments").createIndex({ subscriptionId: 1 }, { unique: true, sparse: true }),
    db.collection("payments").createIndex({ userId: 1, createdAt: -1 }),
    db.collection("stripe_events").createIndex({ eventId: 1 }, { unique: true }),
    db.collection("user").createIndex({ email: 1 }, { unique: true, sparse: true }),
  ];
  const results = await Promise.allSettled(jobs);
  for (const r of results) {
    if (r.status === "rejected") console.error("[ensureIndexes]", r.reason?.message);
  }
  return results;
}

export function safeUser(u) {
  if (!u) return null;
  return {
    id: String(u._id),
    name: u.name || "",
    email: u.email || "",
    image: u.image || null,
    role: u.role || "user",
    premium: u.premium === true || u.isPremium === true,
    emailVerified: u.emailVerified === true,
    createdAt: u.createdAt || null,
    updatedAt: u.updatedAt || null,
    subscriptionStatus: u.subscriptionStatus || (u.premium ? "active" : "none"),
    stripeSubscriptionId: u.stripeSubscriptionId || u.subscriptionId || null,
    subscriptionCurrentPeriodEnd: u.subscriptionCurrentPeriodEnd || null,
  };
}
