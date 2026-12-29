// onlineOrderController.js — Swiggy/Zomato online orders → InWallz delivery bills.
//
// Flow for ingest (POST /api/online-orders/ingest { platform, text }):
//   1. Is this platform switched ON for the shop? (the existing Order-types
//      switch: printer_settings.order_channels contains swiggy/zomato)
//   2. Read the printout TEXT -> items + totals (utils/onlineOrderParser).
//   3. Already booked? (dedupe on platform + the platform's order number) -> stop.
//   4. Map every printed item to a menu item. Any unmapped -> DON'T book; return
//      the unmapped names so the till can prompt the owner to map them. Booking a
//      half-read bill would wreck stock and reports, so we refuse instead.
//   5. Create a normal Delivery order at the SHOP's own menu prices (the kitchen
//      and stock care about what was sold, not Swiggy's customer-facing total,
//      which includes their discounts/commissions — that number is kept in notes
//      for reference only).
//
// Everything here is gated behind the per-shop toggles (default OFF), so shops
// that don't use it (Tasty Travel, the salon) are never affected.

const orderModel = require("../models/orderModel");
const onlineOrderModel = require("../models/onlineOrderModel");
const printerSettingModel = require("../models/printerSettingModel");
const generateOrderNumber = require("../utils/orderNumber");
const { getAutoCharges } = require("../utils/billingCharges");
const { totalsFromItems } = require("../utils/billing");
const { parseOnlineOrder } = require("../utils/onlineOrderParser");
const { success, error } = require("../utils/response");

function normPlatform(p) {
  const s = String(p || "").toLowerCase().trim();
  return s === "swiggy" || s === "zomato" ? s : null;
}
const label = (p) => onlineOrderModel.platformLabel(p);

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

  if (!platform) return error(res, "Unknown platform (expected swiggy or zomato).", 400);
  if (!text || !String(text).trim()) return error(res, "No order text received.", 400);

  platformEnabled(restaurantId, platform, (err, on) => {
    if (err) return error(res, err.message, 500);
    if (!on) {
      return error(
        res,
        `${label(platform)} isn't enabled for this shop. Turn it on in Settings → Printers & Kitchen → Order types.`,
        403
      );
    }

    const parsed = parseOnlineOrder(text);
    if (!parsed.items.length) {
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

      onlineOrderModel.getMappings(restaurantId, platform, (err, mapRows) => {
        if (err) return error(res, err.message, 500);
        const { mapped, unmapped } = onlineOrderModel.matchItems(parsed.items, mapRows);

        if (unmapped.length) {
          // Refuse to book a partially-read bill. The till shows these so the
          // owner can link them, then re-capture.
          return res.status(409).json({
            success: false,
            code: "unmapped_items",
            message: "Some items aren't linked to your menu yet. Link them, then re-send.",
            unmapped,
            parsed: { items: parsed.items, total: parsed.total, platform: label(platform), ref },
            warnings: parsed.warnings,
          });
        }

        // Price at the shop's own menu, total with the shop's auto charges.
        orderModel.priceCartItems(mapped, restaurantId, (err, priced) => {
          if (err) return error(res, err.message, 400);
          getAutoCharges(restaurantId, "Delivery", (err, autoCharges) => {
            if (err) return error(res, err.message, 500);
            const { subtotal, tax, service_charge, grand_total } = totalsFromItems(priced, autoCharges, 0);

            generateOrderNumber(restaurantId, (err, orderNumber) => {
              if (err) return error(res, err.message, 500);

              const otpBit = parsed.otp ? ` · OTP ${parsed.otp}` : "";
              const platTotal = parsed.total != null ? ` · ${label(platform)} total ₹${parsed.total}` : "";
              const order = {
                restaurant_id: restaurantId,
                customer_id: null,
                table_id: null,
                employee_id: userId, // the staff member whose till captured it
                order_number: orderNumber,
                order_type: "Delivery",
                source: label(platform), // "Swiggy" | "Zomato" — the channel tag
                cust_name: parsed.customerName || null,
                customer_address: parsed.address || null,
                order_status: "Preparing",
                payment_status: parsed.paid === false ? "Pending" : "Paid",
                subtotal,
                discount: 0,
                discount_percent: null,
                tax,
                service_charge,
                grand_total,
                notes: `${label(platform)} #${ref || "?"}${otpBit}${platTotal}`,
              };

              orderModel.createOrder(order, (err, result) => {
                if (err) return error(res, err.message, 500);
                const orderId = result.insertId;

                orderModel.createOrderItems(priced, orderId, (err) => {
                  if (err) return error(res, err.message, 500);

                  onlineOrderModel.setOnlineRef(orderId, ref, (refErr) => {
                    if (refErr) console.error("online_ref set failed:", refErr.message);
                    return success(
                      res,
                      `${label(platform)} order booked as a Delivery bill.`,
                      {
                        order_id: orderId,
                        order_number: orderNumber,
                        grand_total,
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
  });
};
