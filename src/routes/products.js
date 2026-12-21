import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDb, toId } from "../db.js";
import { authenticateJWT, requireVendor, requireAdmin, isPremium } from "../auth.js";
import { ok, fail, parsePaging, escapeRegExp } from "../helpers.js";
import { categories } from "../config.js";

const r = Router();
const FREE_LIMIT = 3;

function cleanProduct(body, existing = {}) {
  const name = String(body.name ?? existing.name ?? "").trim();
  const description = String(body.description ?? existing.description ?? "").trim();
  const price = Number(body.price ?? existing.price);
  const category = String(body.category ?? existing.category ?? "").trim();
  const image = String(body.image ?? existing.image ?? "").trim();
  if (!name) throw Object.assign(new Error("Product name is required"), { status: 400 });
  if (!description) throw Object.assign(new Error("Description is required"), { status: 400 });
  if (!Number.isFinite(price) || price <= 0) throw Object.assign(new Error("Valid price is required"), { status: 400 });
  if (!categories.includes(category)) throw Object.assign(new Error("Invalid category"), { status: 400 });
  if (!image) throw Object.assign(new Error("Product image is required"), { status: 400 });
  return { name, description, price: Math.round(price * 100) / 100, category, image };
}

async function findProduct(db, id) {
  // toId() returns an ObjectId only for valid ObjectId strings; anything else
  // stays a string _id. (Previous try/catch also swallowed real DB errors.)
  const oid = toId(id);
  const filter = oid instanceof ObjectId ? { _id: oid } : { _id: String(id) };
  return db.collection("products").findOne(filter);
}

// Public approved list with search/filter/sort/pagination
r.get("/", async (req, res, next) => {
  try {
    const db = await getDb();
    const { page, limit, skip } = parsePaging(req, 12);
    const filter = { status: "approved" };
    if (req.query.category) filter.category = req.query.category;
    if (req.query.search) filter.name = { $regex: escapeRegExp(req.query.search), $options: "i" };
    const price = {};
    const min = Number(req.query.minPrice), max = Number(req.query.maxPrice);
    if (Number.isFinite(min) && req.query.minPrice) price.$gte = min;
    if (Number.isFinite(max) && req.query.maxPrice) price.$lte = max;
    if (Object.keys(price).length) filter.price = price;
    let sort = { createdAt: -1 };
    if (req.query.sort === "price-asc") sort = { price: 1 };
    if (req.query.sort === "price-desc") sort = { price: -1 };
    if (req.query.sort === "newest") sort = { createdAt: -1 };
    const total = await db.collection("products").countDocuments(filter);
    const items = await db.collection("products").find(filter).sort(sort).skip(skip).limit(limit).toArray();
    ok(res, { items, page, limit, total, totalPages: Math.ceil(total / limit) });
  } catch (e) { next(e); }
});

r.get("/mine", authenticateJWT, requireVendor, async (req, res, next) => {
  try {
    const db = await getDb();
    const items = await db.collection("products")
      .find({ vendorId: String(req.dbUser._id) }).sort({ createdAt: -1 }).toArray();
    ok(res, { items, total: items.length, premium: isPremium(req.dbUser) });
  } catch (e) { next(e); }
});

r.get("/:id", async (req, res, next) => {
  try {
    const db = await getDb();
    const p = await findProduct(db, req.params.id);
    if (!p) return fail(res, 404, "Product not found");
    if (p.status !== "approved") return fail(res, 404, "Product not found");
    ok(res, p);
  } catch (e) { next(e); }
});

r.post("/", authenticateJWT, requireVendor, async (req, res, next) => {
  try {
    const db = await getDb();
    const data = cleanProduct(req.body?.product || req.body || {});
    const vendorId = String(req.dbUser._id);
    if (!isPremium(req.dbUser)) {
      const count = await db.collection("products").countDocuments({ vendorId, status: { $ne: "rejected" } });
      if (count >= FREE_LIMIT) {
        return fail(res, 403, "Free plan limit reached (3 active menu items). Upgrade to Premium for unlimited items.", { code: "PREMIUM_REQUIRED", limit: FREE_LIMIT, count });
      }
    }
    const now = new Date();
    const doc = {
      ...data, vendorId,
      vendorName: req.dbUser.name || "", vendorEmail: req.dbUser.email || "",
      vendorPremium: isPremium(req.dbUser),
      status: "pending", createdAt: now, updatedAt: now,
    };
    const ins = await db.collection("products").insertOne(doc);
    ok(res, { ...doc, _id: ins.insertedId }, "Product created and submitted for approval", 201);
  } catch (e) { next(e); }
});

r.put("/:id", authenticateJWT, requireVendor, async (req, res, next) => {
  try {
    const db = await getDb();
    const existing = await findProduct(db, req.params.id);
    if (!existing) return fail(res, 404, "Product not found");
    if (String(existing.vendorId) !== String(req.dbUser._id)) return fail(res, 403, "Forbidden: not your product");
    const data = cleanProduct(req.body?.product || req.body || {}, existing);
    const changed = ["name", "description", "price", "category", "image"].some((k) => String(data[k]) !== String(existing[k]));
    const update = { $set: { ...data, updatedAt: new Date(), ...(existing.status === "approved" && changed ? { status: "pending" } : {}) } };
    await db.collection("products").updateOne({ _id: existing._id }, update);
    const p = await findProduct(db, req.params.id);
    ok(res, p, changed && existing.status === "approved" ? "Product updated and resubmitted for approval" : "Product updated");
  } catch (e) { next(e); }
});

r.delete("/:id", authenticateJWT, requireVendor, async (req, res, next) => {
  try {
    const db = await getDb();
    const existing = await findProduct(db, req.params.id);
    if (!existing) return fail(res, 404, "Product not found");
    if (String(existing.vendorId) !== String(req.dbUser._id)) return fail(res, 403, "Forbidden: not your product");
    await db.collection("products").deleteOne({ _id: existing._id });
    ok(res, {}, "Product deleted");
  } catch (e) { next(e); }
});

// Admin approval + listing
r.get("/admin/all", authenticateJWT, requireAdmin, async (req, res, next) => {
  try {
    const db = await getDb();
    const filter = {};
    if (req.query.status) filter.status = req.query.status;
    if (req.query.search) filter.name = { $regex: escapeRegExp(req.query.search), $options: "i" };
    const { page, limit, skip } = parsePaging(req);
    const total = await db.collection("products").countDocuments(filter);
    const items = await db.collection("products").find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray();
    ok(res, { items, page, limit, total, totalPages: Math.ceil(total / limit) });
  } catch (e) { next(e); }
});

r.patch("/admin/:id/status", authenticateJWT, requireAdmin, async (req, res, next) => {
  try {
    const status = String(req.body?.status || "");
    if (!["approved", "rejected"].includes(status)) return fail(res, 400, "Status must be approved or rejected");
    const db = await getDb();
    const p = await findProduct(db, req.params.id);
    if (!p) return fail(res, 404, "Product not found");
    await db.collection("products").updateOne({ _id: p._id }, { $set: { status, updatedAt: new Date() } });
    ok(res, { ...p, status }, `Product ${status}`);
  } catch (e) { next(e); }
});

export default r;
