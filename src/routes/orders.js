import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDb, toId } from "../db.js";
import { authenticateJWT, requireVendor, requireAdmin } from "../auth.js";
import { ok, fail, parsePaging, escapeRegExp } from "../helpers.js";

const r = Router();

// toId() returns an ObjectId only for valid ObjectId strings; anything else
// stays a string _id. (Previous try/catch also swallowed real DB errors.)
function oidFilter(id) {
  const oid = toId(id);
  return oid instanceof ObjectId ? { _id: oid } : { _id: String(id) };
}
async function findOrder(db, id) {
  return db.collection("orders").findOne(oidFilter(id));
}
async function findProduct(db, id) {
  return db.collection("products").findOne(oidFilter(id));
}

const transitions = {
  pending: ["accepted", "cancelled", "rejected"],
  accepted: ["completed", "cancelled"],
  completed: [], cancelled: [], rejected: [],
};

r.post("/", authenticateJWT, async (req, res, next) => {
  try {
    const body = req.body || {};
    const productId = body.productId || body.menuItemId;
    if (!productId) return fail(res, 400, "productId is required");
    const quantity = Number(body.quantity ?? 1);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 50) return fail(res, 400, "Quantity must be 1-50");
    const deliveryDate = String(body.deliveryDate || "").trim();
    const deliveryAddress = String(body.deliveryAddress || "").trim();
    if (!deliveryDate) return fail(res, 400, "Delivery date is required");
    if (!deliveryAddress) return fail(res, 400, "Delivery address is required");
    const db = await getDb();
    const product = await findProduct(db, productId);
    if (!product || product.status !== "approved") return fail(res, 404, "Product not available");
    const customerId = String(req.dbUser._id);
    const dupe = await db.collection("orders").findOne({
      customerId, productId: String(product._id), deliveryDate,
      status: { $in: ["pending", "accepted"] },
    });
    if (dupe) return fail(res, 409, "You already have an active order for this item on this delivery date");
    const price = Number(product.price);
    const now = new Date();
    const doc = {
      customerId, customerName: req.dbUser.name || "", customerEmail: req.dbUser.email || "",
      productId: String(product._id), vendorId: String(product.vendorId),
      vendorName: product.vendorName || "", vendorEmail: product.vendorEmail || "",
      productName: product.name, productImage: product.image, price,
      quantity, total: Math.round(price * quantity * 100) / 100,
      deliveryDate, deliveryAddress,
      message: String(body.message || body.specialInstructions || "").trim(),
      status: "pending", createdAt: now, updatedAt: now,
    };
    const ins = await db.collection("orders").insertOne(doc);
    ok(res, { ...doc, _id: ins.insertedId }, "Order placed successfully", 201);
  } catch (e) { next(e); }
});

r.get("/mine", authenticateJWT, async (req, res, next) => {
  try {
    const db = await getDb();
    const items = await db.collection("orders").find({ customerId: String(req.dbUser._id) }).sort({ createdAt: -1 }).toArray();
    ok(res, { items, total: items.length });
  } catch (e) { next(e); }
});

r.get("/incoming", authenticateJWT, requireVendor, async (req, res, next) => {
  try {
    const db = await getDb();
    const filter = { vendorId: String(req.dbUser._id) };
    if (req.query.status) filter.status = req.query.status;
    const items = await db.collection("orders").find(filter).sort({ createdAt: -1 }).toArray();
    ok(res, { items, total: items.length });
  } catch (e) { next(e); }
});

r.patch("/:id/cancel", authenticateJWT, async (req, res, next) => {
  try {
    const db = await getDb();
    const o = await findOrder(db, req.params.id);
    if (!o) return fail(res, 404, "Order not found");
    if (String(o.customerId) !== String(req.dbUser._id)) return fail(res, 403, "Forbidden");
    if (o.status !== "pending") return fail(res, 400, "Only pending orders can be cancelled by customer");
    await db.collection("orders").updateOne({ _id: o._id }, { $set: { status: "cancelled", updatedAt: new Date() } });
    ok(res, { ...o, status: "cancelled" }, "Order cancelled");
  } catch (e) { next(e); }
});

r.patch("/:id/status", authenticateJWT, requireVendor, async (req, res, next) => {
  try {
    const status = String(req.body?.status || "");
    if (!["accepted", "cancelled", "rejected", "completed"].includes(status)) return fail(res, 400, "Invalid status");
    const db = await getDb();
    const o = await findOrder(db, req.params.id);
    if (!o) return fail(res, 404, "Order not found");
    if (String(o.vendorId) !== String(req.dbUser._id)) return fail(res, 403, "Forbidden: not your order");
    if (!transitions[o.status]?.includes(status)) return fail(res, 400, `Cannot move order from ${o.status} to ${status}`);
    await db.collection("orders").updateOne({ _id: o._id }, { $set: { status, updatedAt: new Date() } });
    ok(res, { ...o, status }, "Order updated");
  } catch (e) { next(e); }
});

r.get("/admin/all", authenticateJWT, requireAdmin, async (req, res, next) => {
  try {
    const db = await getDb();
    const filter = {};
    if (req.query.status) filter.status = req.query.status;
    const search = escapeRegExp(req.query.search);
    if (req.query.search) filter.$or = [
      { productName: { $regex: search, $options: "i" } },
      { customerName: { $regex: search, $options: "i" } },
      { customerEmail: { $regex: search, $options: "i" } },
    ];
    const { page, limit, skip } = parsePaging(req);
    const total = await db.collection("orders").countDocuments(filter);
    const items = await db.collection("orders").find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray();
    ok(res, { items, page, limit, total, totalPages: Math.ceil(total / limit) });
  } catch (e) { next(e); }
});

export default r;
