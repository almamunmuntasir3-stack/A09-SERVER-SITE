import express from "express";
import cors from "cors";
import { config } from "./src/config.js";
import { getDb, ensureIndexes, closeDb } from "./src/db.js";
import { errHandler, notFound } from "./src/helpers.js";
import productsRouter from "./src/routes/products.js";
import ordersRouter from "./src/routes/orders.js";
import usersRouter from "./src/routes/users.js";
import uploadRouter from "./src/routes/upload.js";
import stripeRouter, { stripeWebhook } from "./src/routes/stripe.js";

const app = express();

app.use(cors({
  origin: config.frontendUrl,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
  credentials: false,
}));

// Stripe webhook MUST receive the raw body and be registered before express.json().
app.post("/api/stripe/webhook", express.raw({ type: "application/json" }), stripeWebhook);

app.use(express.json({ limit: "1mb" }));

app.get("/api/health", (req, res) => res.json({ success: true, message: "PizzaHub API running", data: { env: config.nodeEnv } }));

app.use("/api/products", productsRouter);
app.use("/api/orders", ordersRouter);
app.use("/api/users", usersRouter);
app.use("/api/upload", uploadRouter);
app.use("/api/stripe", stripeRouter);

app.use(notFound);
app.use(errHandler);

async function start() {
  const db = await getDb();
  await ensureIndexes(db);
  const server = app.listen(config.port, () => {
    console.log(`PizzaHub Express API listening on port ${config.port}`);
  });
  // Graceful shutdown: stop accepting traffic, then close MongoClient exactly once.
  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal} received — shutting down gracefully`);
    server.close(async () => {
      await closeDb();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

start().catch((err) => {
  console.error("Failed to start server:", err.message);
  process.exit(1);
});
