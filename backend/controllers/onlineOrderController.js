// onlineOrderController.js — Swiggy/Zomato/Ownly online orders → InWallz bills.
//
// Flow for ingest (POST /api/online-orders/ingest { platform, text }):
//   1. Is this platform switched ON for the shop? (the existing Order-types
//      switch: printer_settings.order_channels contains swiggy/zomato/ownly)
//   2. Read the printout TEXT -> items + totals (utils/onlineOrderParser).
//   3. Already booked? (dedupe on platform + the platform's order number) -> stop.
//   4. Soft-match each printed item to the menu BY NAME so its sales roll up
//      under the right menu line in reports (e.g. Idly via Zomato adds to the
//      Idly count). We do NOT map prices or refuse unmatched items: the
//      platform's own printed amount is kept (Swiggy/Zomato/counter rates
//      differ), an unmatched item is still recorded (by printed name) and still
//      counts in Online sales. No stock is touched.
//   5. Book it as a finalized Delivery bill tagged source = Swiggy/Zomato/Ownly,
//      grand_total = the platform's printed total. It is NOT a cash/card/UPI
//      payment (no payment row) — it is counted in its own Online bucket by
//      `source`. order_status = Completed so it shows in the cashier's Bills.
//
// Everything here is gated behind the per-shop toggles (default OFF), so shops
// that don't use it (Tasty Travel, the salon) are never affected.

const orderModel = require("../models/orderModel");
const onlineOrderModel = require("../models/onlineOrderModel");
const printerSettingModel = require("../models/printerSettingModel");
const generateOrderNumber = require("../utils/orderNumber");
const { parseOnlineOrder } = require("../utils/onlineOrderParser");
const { success, error } = require("../utils/response");

function normPlatform(p) {
  const s = String(p || "").toLowerCase().trim();
  return s === "swiggy" || s === "zomato" || s === "ownly" ? s : null;
}
const label = (p) => onlineOrderModel.platformLabel(p);
const money2 = (n) => Number((Number(n) || 0).toFixed(2));

// Is this platform switched on for the shop? Reuses the EXISTING per-shop order
// channels (Admin → Settings → Printers & Kitchen → Order types), stored as a
// CSV in printer_settings.order_channels — the same switch that lets the cashier
// pick Swiggy/Zomato manually. One source of truth, no duplicate toggle.
function platformEnabled(restaurantId, platform, cb) {
  printerSettingModel.getPrinterSetting(restaurantId, (err, result) => {
    if (err) return cb(err);
    const channels = String(result.setting?.order_channels || "")
      .split(",")
      .map((s) => s.trim().toLowerCase());
    cb(null, channels.includes(platform));
  });
}

// ── item mapping ─────────────────────────────────────────────────────────────

// GET /api/online-orders/mappings?platform=zomato
exports.getMappings = (req, res) => {
  const restaurantId = req.user.restaurant_id;
  onlineOrderModel.getMappings(restaurantId, req.query.platform || null, (err, rows) => {
    if (err) return error(res, err.message, 500);
    onlineOrderModel.getMenuForMapping(restaurantId, (err2, menu) => {
      if (err2) return error(res, err2.message, 500);
      success(res, "OK", { mappings: rows, menu });
    });
  });
};

// POST /api/online-orders/mappings  { platform, external_name, menu_item_id }
exports.saveMapping = (req, res) => {
  const { platform, external_name, menu_item_id } = req.body;
  onlineOrderModel.upsertMapping(
    req.user.restaurant_id,
    platform,
    external_name,
    Number(menu_item_id),
    (err) => {
      if (err) return error(res, err.message, 400);
      success(res, "Item linked.", null, 201);
    }
  );
};

// DELETE /api/online-orders/mappings/:id
exports.deleteMapping = (req, res) => {
  onlineOrderModel.deleteMapping(req.user.restaurant_id, Number(req.params.id), (err) => {
    if (err) return error(res, err.message, 500);
    success(res, "Link removed.");
  });
};

// ── ingest ───────────────────────────────────────────────────────────────────

// POST /api/online-orders/ingest  { platform, text }
exports.ingest = (req, res) => {
  const restaurantId = req.user.restaurant_id;
  const userId = req.user.id;
  const platform = normPlatform(req.body.platform);
  const text = req.body.text;
  const ING = "[online-ingest]";
  console.log(`${ING} rid=${restaurantId} platform=${req.body.platform} textLen=${(text || "").length}`);

  if (!platform) return error(res, "Unknown platform (expected swiggy, zomato or ownly).", 400);
  if (!text || !String(text).trim()) return error(res, "No order text received.", 400);

  platformEnabled(restaurantId, platform, (err, on) => {
    if (err) return error(res, err.message, 500);
    if (!on) {
      console.log(`${ING} REJECT: ${platform} not enabled for rid=${restaurantId}`);
      return error(
        res,
        `${label(platform)} isn't enabled for this shop. Turn it on in Settings → Printers & Kitchen → Order types.`,
        403
      );
    }

    const parsed = parseOnlineOrder(text);
    console.log(`${ING} parsed platform=${parsed.platform} ok=${parsed.ok} items=${parsed.items.length} ref=${parsed.externalNumber}`);
    if (!parsed.items.length) {
      console.log(`${ING} REJECT unreadable: ${JSON.stringify(parsed.warnings)}`);
      return res.status(422).json({
        success: false,
        code: "unreadable",
        message: "Couldn't read any items from this printout.",
        warnings: parsed.warnings,
      });
    }

    const ref = parsed.externalNumber;

    onlineOrderModel.findByRef(restaurantId, platform, ref, (err, existing) => {
      if (err) return error(res, err.message, 500);
      if (existing) {
        // Idempotent: a reprint must not create a second bill.
        return success(
          res,
          "This order is already in InWallz.",
          { order_id: existing.id, order_number: existing.order_number, duplicate: true },
          200
        );
      }

      // Resolve each printed item to a menu line: first the shop's manual links
      // (Settings → Online Items), then a direct name match. The link is what
      // lets a name the menu doesn't carry verbatim — e.g. Ownly's
      // "Idly (2 pcs)" → the menu's "Idly" — match and (for Ownly) price.
      onlineOrderModel.getMenuForMapping(restaurantId, (err, menuRows) => {
        if (err) return error(res, err.message, 500);
        onlineOrderModel.getMappings(restaurantId, platform, (mapErr, mapRows) => {
          if (mapErr) return error(res, mapErr.message, 500);
          const { matched, unmatched } = onlineOrderModel.matchToMenu(parsed.items, menuRows, mapRows, platform);

        // Totals come straight from the printout — the platform's amount IS the
        // sale (their rates differ from the counter), so we don't re-price.
        const itemsSum = money2(
          [...matched, ...unmatched].reduce((s, it) => s + (Number(it.total) || 0), 0)
        );
        const tax = parsed.taxes != null ? money2(parsed.taxes) : 0;
        const discount = parsed.discount != null ? money2(Math.abs(parsed.discount)) : 0;
        const grand_total = parsed.total != null ? money2(parsed.total) : money2(itemsSum - discount + tax);

        generateOrderNumber(restaurantId, (err, orderNumber) => {
          if (err) return error(res, err.message, 500);

          const otpBit = parsed.otp ? ` · OTP ${parsed.otp}` : "";
          const platTotal = parsed.total != null ? ` · ${label(platform)} total ₹${parsed.total}` : "";
          // Unmatched items have no menu line, so they can't be an order_items
          // row — record them on the bill so nothing is lost and the amount is
          // still accounted for in the total / Online sales.
          const unmatchedBit = unmatched.length
            ? ` · Unmatched: ${unmatched.map((u) => `${u.name} ×${u.quantity} ₹${u.total}`).join(", ")}`
            : "";

          const order = {
            restaurant_id: restaurantId,
            customer_id: null,
            table_id: null,
            employee_id: userId, // the staff member whose till captured it
            order_number: orderNumber,
            order_type: "Delivery",
            source: label(platform), // "Swiggy" | "Zomato" | "Ownly" — the channel tag
            cust_name: parsed.customerName || null,
            customer_address: parsed.address || null,
            order_status: "Completed", // already made by the platform; we just record it
            payment_status: parsed.paid === false ? "Pending" : "Paid",
            subtotal: itemsSum,
            discount,
            discount_percent: null,
            tax,
            service_charge: 0,
            grand_total,
            no_kitchen: 1, // no InWallz KOT — the platform's own ticket already printed
            notes: `${label(platform)} #${ref || "?"}${otpBit}${platTotal}${unmatchedBit}`,
            // The exact captured platform slip, kept verbatim so the cashier can
            // view / reprint it from Recent Bills in the same text it came in.
            online_receipt: String(text || "").trim() || null,
          };

          orderModel.createOrder(order, (err, result) => {
            if (err) return error(res, err.message, 500);
            const orderId = result.insertId;

            // Only matched items become order_items — they carry a menu_item_id,
            // so their sales roll up by menu line in reports. We keep the
            // platform's printed price/total (not the shop menu price).
            const lines = matched.map((m) => ({
              menu_item_id: m.menu_item_id,
              quantity: m.quantity,
              price: money2(m.price),
              total: money2(m.total),
              // Keep the EXACT slip name on the line (e.g. "Parota (2 pcs)") so
              // the recent bill shows what the customer ordered, not the menu
              // line it rolled up under for reports. Reused notes column.
              notes: m.name || null,
            }));

            orderModel.createOrderItems(lines, orderId, (err) => {
              if (err) return error(res, err.message, 500);

              onlineOrderModel.setOnlineRef(orderId, ref, (refErr) => {
                if (refErr) console.error("online_ref set failed:", refErr.message);
                console.log(`${ING} BOOKED ${orderNumber} total=${grand_total} matched=${matched.length} unmatched=${unmatched.length}`);
                return success(
                  res,
                  `${label(platform)} order booked.`,
                  {
                    order_id: orderId,
                    order_number: orderNumber,
                    grand_total,
                    matched: matched.length,
                    unmatched: unmatched.map((u) => u.name),
                    warnings: parsed.warnings,
                  },
                  201
                );
              });
            });
          });
        });
          });
      });
    });
  });
};
