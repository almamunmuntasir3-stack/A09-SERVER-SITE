import { Router } from "express";
import { getDb, safeUser } from "../db.js";
import { authenticateJWT, requireAdmin, isPremium } from "../auth.js";
import { ok, fail, parsePaging, escapeRegExp } from "../helpers.js";

const r = Router();

r.get("/me", authenticateJWT, async (req, res) => {
  ok(res, { ...safeUser(req.dbUser), premium: isPremium(req.dbUser) });
});

r.patch("/me/profile", authenticateJWT, async (req, res, next) => {
  try {
    const db = await getDb();
    const set = {};
    if (typeof req.body?.name === "string" && req.body.name.trim()) set.name = req.body.name.trim();
    if (typeof req.body?.image === "string") set.image = req.body.image.trim() || null;
    // role / premium are NEVER updatable from the frontend.
    if (!Object.keys(set).length) return fail(res, 400, "Nothing to update");
    set.updatedAt = new Date();
    await db.collection("user").updateOne({ _id: req.dbUser._id }, { $set: set });
    const fresh = await db.collection("user").findOne({ _id: req.dbUser._id });
    ok(res, { ...safeUser(fresh), premium: isPremium(fresh) }, "Profile updated");
  } catch (e) { next(e); }
});

r.get("/me/dashboard", authenticateJWT, async (req, res, next) => {
  try {
    const db = await getDb();
    const uid = String(req.dbUser._id);
    const role = req.dbUser.role || "user";
    const user = { ...safeUser(req.dbUser), premium: isPremium(req.dbUser) };
    if (role === "admin") {
      const [users, vendors, customers, premiumVendors, products, pendingProducts, orders, pendingOrders, completedOrders] = await Promise.all([
        db.collection("user").countDocuments({}),
        db.collection("user").countDocuments({ role: "vendor" }),
        db.collection("user").countDocuments({ role: "user" }),
        db.collection("user").countDocuments({ role: "vendor", premium: true }),
        db.collection("products").countDocuments({}),
        db.collection("products").countDocuments({ status: "pending" }),
        db.collection("orders").countDocuments({}),
        db.collection("orders").countDocuments({ status: "pending" }),
        db.collection("orders").countDocuments({ status: "completed" }),
      ]);
      return ok(res, { user, stats: { totalUsers: users, totalVendors: vendors, totalCustomers: customers, totalPremiumVendors: premiumVendors, totalProducts: products, pendingProducts, totalOrders: orders, pendingOrders, completedOrders } });
    }
    if (role === "vendor") {
      const [totalProducts, approved, pending, totalOrders, pOrders, aOrders, cOrders] = await Promise.all([
        db.collection("products").countDocuments({ vendorId: uid }),
        db.collection("products").countDocuments({ vendorId: uid, status: "approved" }),
        db.collection("products").countDocuments({ vendorId: uid, status: "pending" }),
        db.collection("orders").countDocuments({ vendorId: uid }),
        db.collection("orders").countDocuments({ vendorId: uid, status: "pending" }),
        db.collection("orders").countDocuments({ vendorId: uid, status: "accepted" }),
        db.collection("orders").countDocuments({ vendorId: uid, status: "cancelled" }),
      ]);
      return ok(res, { user, stats: { totalProducts, approvedProducts: approved, pendingProducts: pending, totalOrders, pendingOrders: pOrders, acceptedOrders: aOrders, cancelledOrders: cOrders } });
    }
    const [total, pending, accepted, cancelled] = await Promise.all([
      db.collection("orders").countDocuments({ customerId: uid }),
      db.collection("orders").countDocuments({ customerId: uid, status: "pending" }),
      db.collection("orders").countDocuments({ customerId: uid, status: "accepted" }),
      db.collection("orders").countDocuments({ customerId: uid, status: "cancelled" }),
    ]);
    const recent = await db.collection("orders").find({ customerId: uid }).sort({ createdAt: -1 }).limit(5).toArray();
    ok(res, { user, stats: { totalOrders: total, pendingOrders: pending, acceptedOrders: accepted, cancelledOrders: cancelled }, recentOrders: recent });
  } catch (e) { next(e); }
});

// Admin user APIs
r.get("/admin/all", authenticateJWT, requireAdmin, async (req, res, next) => {
  try {
    const db = await getDb();
    const filter = {};
    if (req.query.role) filter.role = req.query.role;
    if (req.query.premium === "true") filter.premium = true;
    if (req.query.premium === "false") filter.premium = { $ne: true };
    const search = escapeRegExp(req.query.search);
    if (req.query.search) filter.$or = [
      { name: { $regex: search, $options: "i" } },
      { email: { $regex: search, $options: "i" } },
    ];
    const { page, limit, skip } = parsePaging(req);
    const total = await db.collection("user").countDocuments(filter);
    const docs = await db.collection("user").find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray();
    const items = await Promise.all(docs.map(async (u) => {
      const productCount = await db.collection("products").countDocuments({ vendorId: String(u._id) });
      return { ...safeUser(u), productCount };
    }));
    ok(res, { items, page, limit, total, totalPages: Math.ceil(total / limit) });
  } catch (e) { next(e); }
});

r.get("/admin/:id", authenticateJWT, requireAdmin, async (req, res, next) => {
  try {
    const db = await getDb();
    const { loadDbUser } = await import("../auth.js");
    const u = await loadDbUser(req.params.id);
    if (!u) return fail(res, 404, "User not found");
    ok(res, safeUser(u)); // safeUser exposes no password hashes / tokens
  } catch (e) { next(e); }
});

export default r;
