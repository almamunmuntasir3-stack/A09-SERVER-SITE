import { Router } from "express";
import Stripe from "stripe";
import { config } from "../config.js";
import { getDb, userIdFilter } from "../db.js";
import { authenticateJWT, requireVendor, isPremium } from "../auth.js";
import { ok, fail } from "../helpers.js";

const r = Router();
let stripeClient = null;
function stripe() {
  if (!config.stripeSecretKey) throw Object.assign(new Error("Stripe is not configured"), { status: 500 });
  if (!stripeClient) stripeClient = new Stripe(config.stripeSecretKey);
  return stripeClient;
}

async function updateUserPremium(db, userId, fields) {
  await db.collection("user").updateOne(userIdFilter(userId), { $set: { ...fields, updatedAt: new Date() } });
}

/**
 * Current period end for a subscription. In the installed Stripe API version
 * (stripe@23 / API 2026-12-16) `current_period_end` lives on the subscription
 * ITEM, not on the subscription object; fall back to the legacy top-level field.
 */
function subscriptionPeriodEnd(sub) {
  const end = sub?.items?.data?.[0]?.current_period_end ?? sub?.current_period_end ?? null;
  return end ? new Date(end * 1000) : null;
}

/** Reconcile a user's premium state from their real Stripe subscription (never from frontend). */
async function syncFromStripe(db, user) {
  const subId = user.stripeSubscriptionId || user.subscriptionId;
  if (!subId) return user;
  try {
    const sub = await stripe().subscriptions.retrieve(subId);
    const active = sub.status === "active" || sub.status === "trialing";
    const periodEnd = subscriptionPeriodEnd(sub);
    await updateUserPremium(db, String(user._id), {
      premium: active,
      subscriptionStatus: sub.status,
      subscriptionCurrentPeriodEnd: periodEnd,
    });
    return { ...user, premium: active, subscriptionStatus: sub.status, subscriptionCurrentPeriodEnd: periodEnd };
  } catch {
    return user; // keep DB state if Stripe is unreachable
  }
}

r.post("/create-checkout-session", authenticateJWT, requireVendor, async (req, res, next) => {
  try {
    if (!config.stripePriceId) return fail(res, 500, "Stripe price is not configured");
    if (isPremium(req.dbUser)) return fail(res, 409, "Vendor is already Premium");
    const db = await getDb();
    const user = await syncFromStripe(db, req.dbUser);
    if (isPremium(user)) return fail(res, 409, "Vendor is already Premium");
    const email = user.email;
    const session = await stripe().checkout.sessions.create(
      {
        mode: "subscription",
        line_items: [{ price: config.stripePriceId, quantity: 1 }],
        customer_email: email,
        client_reference_id: String(user._id),
        metadata: { userId: String(user._id), email },
        success_url: `${config.frontendUrl}/payment-success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${config.frontendUrl}/payment-cancelled`,
        allow_promotion_codes: false,
        subscription_data: { metadata: { userId: String(user._id), email } },
      },
      // Timestamped so a retry after cancelling an earlier session (Stripe keeps
      // idempotency keys for ~24h) creates a fresh session instead of returning
      // the cancelled/expired one.
      { idempotencyKey: `premium-checkout-${user._id}-${Date.now()}` }
    );
    ok(res, { url: session.url, sessionId: session.id }, "Checkout session created");
  } catch (e) { next(e); }
});

r.get("/subscription-status", authenticateJWT, async (req, res, next) => {
  try {
    const db = await getDb();
    const user = await syncFromStripe(db, req.dbUser);
    const payments = await db.collection("payments")
      .find({ userId: String(user._id) }).sort({ createdAt: -1 }).limit(20).toArray();
    ok(res, {
      premium: isPremium(user),
      subscriptionStatus: user.subscriptionStatus || "none",
      stripeSubscriptionId: user.stripeSubscriptionId || user.subscriptionId || null,
      subscriptionCurrentPeriodEnd: user.subscriptionCurrentPeriodEnd || null,
      payments,
    });
  } catch (e) { next(e); }
});

r.get("/payments", authenticateJWT, requireVendor, async (req, res, next) => {
  try {
    const db = await getDb();
    const items = await db.collection("payments")
      .find({ userId: String(req.dbUser._id) }).sort({ createdAt: -1 }).toArray();
    ok(res, { items, total: items.length });
  } catch (e) { next(e); }
});

// Admin payment records
r.get("/admin/payments", authenticateJWT, async (req, res, next) => {
  try {
    if ((req.dbUser.role || "user") !== "admin") return fail(res, 403, "Forbidden");
    const db = await getDb();
    if (req.query.search) {
      const re = { $regex: String(req.query.search), $options: "i" };
      const items = await db.collection("payments").find({ $or: [{ email: re }, { userEmail: re }, { vendorEmail: re }] }).sort({ createdAt: -1 }).toArray();
      return ok(res, { items, total: items.length });
    }
    const items = await db.collection("payments").find({}).sort({ createdAt: -1 }).limit(200).toArray();
    ok(res, { items, total: items.length });
  } catch (e) { next(e); }
});

/**
 * Stripe webhook — the ONLY source of Premium activation/updating.
 * Raw body is required; this route is registered before express.json() in index.js.
 */
export async function stripeWebhook(req, res) {
  const sig = req.headers["stripe-signature"];
  let event;
  try {
    event = stripe().webhooks.constructEvent(req.body, sig, config.stripeWebhookSecret);
  } catch {
    return res.status(400).json({ success: false, message: "Invalid webhook signature" });
  }
  try {
    const db = await getDb();
    // Idempotency: same Stripe event processed at most once.
    try {
      await db.collection("stripe_events").insertOne({ eventId: event.id, type: event.type, receivedAt: new Date() });
    } catch (e) {
      if (e.code === 11000) return res.json({ received: true, duplicate: true });
      throw e;
    }

    if (event.type === "checkout.session.completed") {
      const session = event.data.object;
      const userId = session.metadata?.userId || session.client_reference_id;
      if (session.mode === "subscription" && session.payment_status === "paid" && userId) {
        // Verify real line items from Stripe — never trust the event payload amounts alone.
        const full = await stripe().checkout.sessions.retrieve(session.id, { expand: ["line_items", "subscription"] });
        const item = full.line_items?.data?.[0];
        const priceId = item?.price?.id;
        const qty = item?.quantity;
        const expectedAmount = item?.price?.unit_amount;
        const okPrice = priceId === config.stripePriceId && qty === 1 && (expectedAmount == null || full.amount_total === expectedAmount);
        if (okPrice) {
          const sub = full.subscription && typeof full.subscription === "object" ? full.subscription : null;
          const now = new Date();
          await db.collection("payments").updateOne(
            { checkoutSessionId: session.id },
            { $set: {
                userId: String(userId), email: full.customer_details?.email || full.customer_email || session.metadata?.email || "",
                userEmail: session.metadata?.email || "", vendorEmail: session.metadata?.email || "",
                checkoutSessionId: session.id, subscriptionId: sub?.id || full.subscription || null,
                paymentIntentId: sub?.latest_invoice?.payment_intent || null,
                priceId, amount: (full.amount_total ?? 0) / 100, amountCents: full.amount_total ?? null,
                currency: full.currency || item?.price?.currency || "usd", status: "paid",
                premiumActivated: true, createdAt: now, verifiedAt: now,
              }, $setOnInsert: { createdAt: now } },
            { upsert: true }
          );
          await updateUserPremium(db, userId, {
            premium: true,
            subscriptionStatus: sub?.status || "active",
            stripeSubscriptionId: sub?.id || full.subscription || null,
            subscriptionId: sub?.id || full.subscription || null,
            subscriptionCurrentPeriodEnd: subscriptionPeriodEnd(sub),
            stripeCheckoutSessionId: session.id,
            premiumVerifiedAt: now,
          });
        }
      }
    } else if (event.type === "customer.subscription.updated" || event.type === "customer.subscription.deleted") {
      const sub = event.data.object;
      const userId = sub.metadata?.userId;
      if (userId) {
        const active = event.type !== "customer.subscription.deleted" && (sub.status === "active" || sub.status === "trialing");
        await updateUserPremium(db, userId, {
          premium: active,
          subscriptionStatus: sub.status,
          stripeSubscriptionId: sub.id, subscriptionId: sub.id,
          subscriptionCurrentPeriodEnd: subscriptionPeriodEnd(sub),
          premiumVerifiedAt: new Date(),
        });
      }
    } else if (event.type === "invoice.payment_failed") {
      const inv = event.data.object;
      // Current Stripe API: parent.subscription_details.{metadata,subscription}.
      // Legacy top-level fields kept as fallback for older webhook payloads.
      const details = inv.parent?.subscription_details || inv.subscription_details;
      const userId = details?.metadata?.userId || inv.metadata?.userId;
      if (userId && details?.subscription) {
        await updateUserPremium(db, userId, { premium: false, subscriptionStatus: "past_due", updatedAt: new Date() });
      }
    }
    res.json({ received: true });
  } catch (err) {
    console.error("[stripe webhook]", err.message);
    res.status(500).json({ success: false, message: "Webhook processing failed" });
  }
}

export default r;
