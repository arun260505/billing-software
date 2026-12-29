const orderModel = require("../models/orderModel");
const printerSettingModel = require("../models/printerSettingModel");
const generateOrderNumber = require("../utils/orderNumber");
const auditLog = require("../utils/auditLog");
const { totalsFromItems } = require("../utils/billing");
const { getAutoCharges } = require("../utils/billingCharges");
const { success, error } = require("../utils/response");
const { isSalon } = require("../utils/businessType");
const { checkDiscount } = require("../utils/discountRules");
const settingsModel = require("../models/settingsModel");
const customerModel = require("../models/customerModel");
const db = require("../config/db");

// Totals come from utils/billing so a bill adds up the same way whether it is
// being created, edited or reprinted. Client-sent totals are ignored — the
// receipt and the database have to agree, and only one of them can be right.
// GST and the service charge are the restaurant's own auto-applied charge rows
// (Admin → Charges); a restaurant with none configured is billed neither.
const computeTotals = totalsFromItems;

// Cart items are normalised (and priced from menu_items) by
// orderModel.priceCartItems — the client's own price is never used.

// Get all orders
exports.getAllOrders = (req, res) => {

    orderModel.getAllOrders(req.user.restaurant_id, (err, results) => {

        if (err) return error(res, err.message, 500);

        return success(res, "Orders fetched.", results);

    });

};

// Get order by ID
exports.getOrderById = (req, res) => {

    orderModel.getOrderById(req.params.id, req.user.restaurant_id, (err, results) => {

        if (err) return error(res, err.message, 500);

        if (results.length === 0) return error(res, "Order not found.", 404);

        return success(res, "Order fetched.", results[0]);

    });

};

// Create order (+ items, + occupy table for Dine-In)
exports.createOrder = (req, res) => {

    const restaurantId = req.user.restaurant_id;   // tenant from JWT, never the body
    const { items } = req.body;

    // A salon has no tables and no dine-in: every bill is a counter bill, which
    // is what Takeaway charges and the reports already key on. Nothing goes to
    // a kitchen, so it starts as a plain new order rather than "Preparing".
    const salon = isSalon(req.user);

    if (salon) {
        req.body.table_id = null;
        req.body.order_type = "Takeaway";
        req.body.order_status = "Pending";
    }

    // customer_id went into the order unchecked, so a bill could be pinned to
    // another restaurant's customer. It must be one of this restaurant's.
    const customerId = req.body.customer_id ? Number(req.body.customer_id) : null;
    req.body.customer_id = customerId;

    // Only a salon bill names a stylist.
    const stylistId = salon && req.body.stylist_id ? Number(req.body.stylist_id) : null;
    req.body.stylist_id = stylistId;

    // Every salon bill carries its customer and the stylist who did the work —
    // the customer history and the stylist board are built from them.
    if (salon && !customerId) return error(res, "Add the customer to this bill.", 400);
    if (salon && !stylistId) return error(res, "Choose the stylist for this bill.", 400);

    const dbp = db.promise();

    Promise.all([
        customerId
            ? dbp.query(
                "SELECT id FROM customers WHERE id = ? AND restaurant_id = ? AND deleted_at IS NULL LIMIT 1",
                [customerId, restaurantId]
            )
            : null,
        stylistId
            ? dbp.query(
                `SELECT id FROM users
                 WHERE id = ? AND restaurant_id = ? AND role = 'stylist'
                   AND status = 'Active' AND deleted_at IS NULL
                 LIMIT 1`,
                [stylistId, restaurantId]
            )
            : null
    ])
        .then(([customerRes, stylistRes]) => {
            if (customerRes && !customerRes[0].length) return error(res, "Customer not found.", 400);
            if (stylistRes && !stylistRes[0].length) return error(res, "That stylist isn't on this salon's staff.", 400);
            return placeOrder(req, res, restaurantId, items);
        })
        .catch((err) => error(res, err.message, 500));

};

function placeOrder(req, res, restaurantId, items) {

    // Price the cart from menu_items before totalling anything. The client's
    // price field is ignored: the receipt and the database have to agree, and
    // a cart posted by a phone is not a source of truth about money.
    orderModel.priceCartItems(items, restaurantId, (err, pricedItems) => {

        if (err) return error(res, err.message, 400);

        getAutoCharges(restaurantId, req.body.order_type || "Dine-In", (err, autoCharges) => {

        if (err) return error(res, err.message, 500);

        settingsModel.getDiscountPolicy(restaurantId, (err, policy) => {

        if (err) return error(res, err.message, 500);

        // A discount is checked against the owner's rule and the real (server-
        // priced) bill, then taken off the goods before tax. The screen checks the
        // same rule, but it is not the authority.
        const goods = pricedItems.reduce((s, it) => s + Number(it.price) * Number(it.quantity), 0);
        // "Selected services" discount mode: the discount covers only the lines
        // the desk left included (no_discount = 0); excluded ones stay full price.
        // With nothing excluded this is the whole bill, so an ordinary order is
        // unchanged. The discount is resolved against — and capped at — this base.
        const discountableGoods = pricedItems.reduce(
            (s, it) => s + (it.no_discount ? 0 : Number(it.price) * Number(it.quantity)), 0);
        const asked = checkDiscount({ policy, role: req.user.role, input: req.body, subtotal: discountableGoods });
        if (asked.problem) return error(res, asked.problem, 400);

        const { subtotal, tax, service_charge, grand_total } = computeTotals(pricedItems, autoCharges, asked.discount);

        const orderType = req.body.order_type || "Dine-In";
        const tableId = req.body.table_id;

        // A phone/delivery bill carries a typed-in number + name (+ address) but
        // no picked customer_id. Turn that into a real customer record and pin the
        // order to it, so the Customers list builds up (and syncs to the cloud) and
        // the same number is recognised next time. Salon bills already arrive with
        // a customer_id and skip this; a counter bill has no number and skips it too.
        // A hiccup here must never block the actual bill — on error we just carry on
        // without a customer_id.
        const ensureCustomer = (next) => {
            const phone = String(req.body.customer_phone || "").trim();
            if (req.body.customer_id || !phone) return next();

            const address = [req.body.customer_address, req.body.customer_locality]
                .map((s) => String(s || "").trim())
                .filter(Boolean)
                .join(", ");

            customerModel.upsertFromOrder(
                restaurantId,
                { mobile: phone, name: req.body.cust_name, address },
                (err, custId) => {
                    if (!err && custId) req.body.customer_id = custId;
                    return next();
                }
            );
        };

        // Create a brand-new order (a table's FIRST send, or any counter/takeaway).
        const createNew = () => {
          ensureCustomer(() => {
            generateOrderNumber(restaurantId, (err, orderNumber) => {

                if (err) return error(res, err.message, 500);

                const order = {
                    ...req.body,
                    restaurant_id: restaurantId,
                    employee_id: req.user.id,           // the logged-in waiter/cashier
                    order_number: orderNumber,
                    order_type: orderType,
                    // Orders auto-start as Preparing — the kitchen is display-only.
                    order_status: req.body.order_status || "Preparing",
                    payment_status: req.body.payment_status || "Pending",
                    subtotal,
                    discount: asked.discount,
                    discount_percent: asked.discount_percent,
                    tax,
                    service_charge,
                    grand_total
                };

                orderModel.createOrder(order, (err, result) => {

                    if (err) return error(res, err.message, 500);

                    const orderId = result.insertId;

                    orderModel.createOrderItems(pricedItems, orderId, (err) => {

                        if (err) return error(res, err.message, 500);

                        const respond = () => success(
                            res,
                            "Order created successfully.",
                            { order_id: orderId, order_number: orderNumber },
                            201
                        );

                        if (orderType === "Dine-In" && tableId) {
                            orderModel.updateTableStatus(
                                tableId,
                                restaurantId,
                                "Occupied",
                                (err) => {
                                    if (err) return error(res, err.message, 500);
                                    return respond();
                                }
                            );
                        } else {
                            return respond();
                        }

                    });

                });
            });
          });
        };

        // A dine-in table runs as ONE order that ACCUMULATES every waiter send,
        // so the table is a single bill (one order number) the whole time it's
        // open — not a new order, and a burnt bill number, per send. When the
        // table already has an open order, the new items are appended to it and
        // its totals bumped; the KOT still prints only the items just sent (the
        // app prints the sent cart). A counter/takeaway order always starts fresh.
        if (orderType === "Dine-In" && tableId) {
            orderModel.getOpenOrderForTable(tableId, restaurantId, (err, openOrder) => {
                if (err) return error(res, err.message, 500);
                if (!openOrder) return createNew();
                orderModel.createOrderItems(pricedItems, openOrder.id, (err) => {
                    if (err) return error(res, err.message, 500);
                    orderModel.addOrderTotals(
                        openOrder.id,
                        restaurantId,
                        { subtotal, tax, service_charge, grand_total },
                        (err) => {
                            if (err) return error(res, err.message, 500);
                            return success(
                                res,
                                "Items added to the table's order.",
                                { order_id: openOrder.id, order_number: openOrder.order_number },
                                201
                            );
                        }
                    );
                });
            });
        } else {
            createNew();
        }

        });

        });

    });

}

// ============================ Waiter board ============================

// GET /api/orders/running
exports.getRunningOrders = (req, res) => {

    // Waiters see only the orders they took; everyone else sees all running orders.
    const employeeId = req.user.role === "waiter" ? req.user.id : null;

    orderModel.getRunningOrders(req.user.restaurant_id, employeeId, (err, results) => {

        if (err) return error(res, err.message, 500);

        return success(res, "Running orders fetched.", results);

    });

};

// GET /api/orders/today-count
exports.getTodaysOrderCount = (req, res) => {

    orderModel.getTodaysOrderCount(req.user.restaurant_id, (err, results) => {

        if (err) return error(res, err.message, 500);

        return success(res, "Today's order count fetched.", Number(results[0].total));

    });

};

// GET /api/orders/customer-by-phone?phone=98xxxxxxxx
// Returning phone-order customer: the most recent name saved for this phone at
// this restaurant, so the cashier's name box can auto-fill. Returns null name
// when the number is new.
exports.getCustomerByPhone = (req, res) => {
    const phone = String(req.query.phone || "").replace(/\D/g, "");
    if (phone.length < 7) return success(res, "Phone too short.", { customer_phone: null, cust_name: null });

    orderModel.findCustomerByPhone(req.user.restaurant_id, phone, (err, row) => {
        if (err) return error(res, err.message, 500);
        return success(res, "Customer lookup done.", {
            customer_phone: row ? row.customer_phone : null,
            cust_name: row ? row.cust_name : null,
            customer_address: row ? row.customer_address : null,
            customer_locality: row ? row.customer_locality : null
        });
    });
};

// GET /api/orders/customer-suggest?phone=979
// Live suggestions as the cashier types a phone number (>= 3 digits): past
// phone-order customers whose number starts with it. Empty list otherwise.
exports.suggestCustomersByPhone = (req, res) => {
    const prefix = String(req.query.phone || "").replace(/\D/g, "");
    if (prefix.length < 3) return success(res, "Need at least 3 digits.", []);

    orderModel.suggestCustomersByPhone(req.user.restaurant_id, prefix, (err, rows) => {
        if (err) return error(res, err.message, 500);
        return success(res, "Suggestions.", (rows || []).map((r) => ({
            customer_phone: r.customer_phone,
            cust_name: r.cust_name || "",
            customer_address: r.customer_address || "",
            customer_locality: r.customer_locality || ""
        })));
    });
};

// PUT /api/orders/:id/serve — waiter marks an order Served (off the kitchen board)
exports.markServed = (req, res) => {

    orderModel.markServed(req.params.id, req.user.restaurant_id, (err) => {

        if (err) return error(res, err.message, 500);

        return success(res, "Order marked as served.");

    });

};

// PUT /api/orders/item/:itemId/serve — mark one order-item served (waiter/cashier)
exports.markItemServed = (req, res) => {

    orderModel.markItemServed(req.params.itemId, req.user.restaurant_id, (err) => {

        if (err) return error(res, err.message, 500);

        return success(res, "Item marked as served.");

    });

};

// PUT /api/orders/item/:itemId/qty — set an item's quantity while editing the
// bill (no kitchen ticket created). Body: { quantity }.
// After an item edit changed an order's total, bring any recorded payment back
// into line (reduce an over-collection, flip Paid/Partial). No-ops on an order
// with no payment — the normal running-order edit. Shared by the three per-item
// endpoints so editing a PAID bill item-by-item can't leave a Sales/Collection gap.
const respondAfterItemEdit = (res, restaurantId, result, message) => {
    if (!result || !result.orderId) return success(res, message, result || null);
    orderModel.reconcilePaymentAfterEdit(result.orderId, restaurantId, (reErr, recon) => {
        if (reErr) console.error("Payment reconcile after item edit failed:", reErr.message);
        return success(res, message, { ...result, recon: recon || null });
    });
};

exports.setItemQuantity = (req, res) => {

    orderModel.setItemQuantity(req.params.itemId, req.user.restaurant_id, req.body.quantity, (err, result) => {

        if (err) return error(res, err.message, 500);

        return respondAfterItemEdit(res, req.user.restaurant_id, result, "Quantity updated.");

    });

};

// PUT /api/orders/item/:itemId/stylist — change the stylist credited with a
// service, including after the bill is settled (salon correct-&-reprint). The
// earnings board reads order_items.stylist_id, so this re-credits the service.
exports.setItemStylist = (req, res) => {
    const stylistId = req.body.stylist_id ? Number(req.body.stylist_id) : null;
    orderModel.setItemStylist(req.params.itemId, req.user.restaurant_id, stylistId, (err, result) => {
        if (err) return error(res, err.message, 500);
        return success(res, "Stylist updated.", result);
    });
};

// POST /api/orders/table/:tableId/item — add an item to the bill (served but not
// recorded). Body: { menu_item_id, quantity }.
exports.addBillItem = (req, res) => {

    orderModel.addBillItem(
        req.params.tableId,
        req.user.restaurant_id,
        req.body.menu_item_id,
        req.body.quantity,
        req.user.id,
        (err, result) => {
            if (err) return error(res, err.message, 500);
            return respondAfterItemEdit(res, req.user.restaurant_id, result, "Item added to the bill.");
        }
    );

};

// DELETE /api/orders/item/:itemId — cancel one item from the bill (waiter edit)
exports.removeItem = (req, res) => {

    orderModel.removeOrderItem(req.params.itemId, req.user.restaurant_id, (err, result) => {

        if (err) return error(res, err.message, 500);

        return respondAfterItemEdit(res, req.user.restaurant_id, result, "Item cancelled.");

    });

};

// PUT /api/orders/table/:tableId/serve — mark all the table's orders served
exports.markTableServed = (req, res) => {

    orderModel.markTableServed(req.params.tableId, req.user.restaurant_id, (err) => {

        if (err) return error(res, err.message, 500);

        return success(res, "Table orders marked as served.");

    });

};

// POST /api/orders/table/:tableId/settle — complete the table's orders + free it
// Body: { payment_method } — recorded against each settled order.
//      or { payments: [{method, amount}], final_total } for split payments.
// `final_total` is the cashier's charged total (may include per-bill charges
// that are not part of the stored order grand_total).
exports.settleTable = (req, res) => {

    // A waiter may settle only when Admin has enabled "waiter can print bill".
    // Cashier/admin always may. Enforced here so it can't be bypassed by the app.
    const finishSettle = () => doSettleTable(req, res);
    if (req.user.role === "waiter") {
        return printerSettingModel.getPrinterSetting(req.user.restaurant_id, (err, data) => {
            if (err) return error(res, err.message, 500);
            if (!Number(data?.setting?.waiter_can_print_bill)) {
                return error(res, "Waiter billing is turned off. Send the bill to the cashier.", 403);
            }
            finishSettle();
        });
    }
    return finishSettle();
};

function doSettleTable(req, res) {

    // Support split payments: body may contain either a single
    // { payment_method } or an array of { method, amount } splits.
    const payments = Array.isArray(req.body.payments) && req.body.payments.length
        ? req.body.payments.map((p) => ({
              method: p.method,
              amount: Number(p.amount)
          }))
        : [{ method: req.body.payment_method || "Cash", amount: null }];

    const finalTotal = req.body.final_total == null ? null : Number(req.body.final_total);

    // Per-bill charges the cashier picked. Only the name/type/amount are read —
    // the rupee value is resolved server-side against the real subtotal, so a
    // charge cannot be worth whatever the screen says it is.
    const charges = Array.isArray(req.body.charges) ? req.body.charges : [];

    orderModel.settleTable(
        req.params.tableId,
        req.user.restaurant_id,
        payments,
        req.user.id,
        finalTotal,
        charges,
        (err, result) => {

            // A refused settle is the cashier's problem to act on (unserved
            // items, a total that no longer matches), not an internal fault.
            if (err) return error(res, err.message, 400);

            // The settled bill's own number, so the receipt prints what is
            // actually stored rather than a string the till made up.
            return success(res, "Table settled and freed.", result || null);

        }
    );

};

// POST /api/orders/tables/:tableId/bill — Anandhi two-step billing, PRINT step.
// Finalise the per-bill charges + total and mark the table "Billing" (shown as
// "Billed") WITHOUT taking payment or freeing it. Settlement is the separate
// settleTable call. Same waiter permission gate as settling.
exports.billTable = (req, res) => {
    const finishBill = () => doBillTable(req, res);
    if (req.user.role === "waiter") {
        return printerSettingModel.getPrinterSetting(req.user.restaurant_id, (err, data) => {
            if (err) return error(res, err.message, 500);
            if (!Number(data?.setting?.waiter_can_print_bill)) {
                return error(res, "Waiter billing is turned off. Send the bill to the cashier.", 403);
            }
            finishBill();
        });
    }
    return finishBill();
};

function doBillTable(req, res) {

    // Per-bill charges the cashier picked — resolved server-side (see settle).
    const charges = Array.isArray(req.body.charges) ? req.body.charges : [];

    orderModel.billTable(
        req.params.tableId,
        req.user.restaurant_id,
        charges,
        (err, result) => {
            if (err) return error(res, err.message, 400);
            return success(res, "Table billed.", result || null);
        }
    );

}

// ============================ Bills (cashier) ============================

// GET /api/orders/bills/today — today's settled bills for the Bills screen
exports.getTodaysBills = (req, res) => {

    orderModel.getTodaysBills(req.user.restaurant_id, (err, results) => {

        if (err) return error(res, err.message, 500);

        return success(res, "Bills fetched.", results);

    });

};

// GET /api/orders/bills/:id — one bill's header (for the receipt)
exports.getBill = (req, res) => {

    orderModel.getBillById(req.params.id, req.user.restaurant_id, (err, results) => {

        if (err) return error(res, err.message, 500);

        if (results.length === 0) return error(res, "Bill not found.", 404);

        return success(res, "Bill fetched.", results[0]);

    });

};

// POST /api/orders/:id/item — add an item to this specific bill.
// Body: { menu_item_id, quantity }
exports.addItemToOrder = (req, res) => {

    orderModel.addItemToOrder(
        req.params.id,
        req.user.restaurant_id,
        req.body.menu_item_id,
        req.body.quantity,
        (err, result) => {
            if (err) return error(res, err.message, 500);
            return success(res, "Item added to the bill.", result);
        }
    );

};

// PUT /api/orders/:id/rebill — recompute an edited bill and bring the recorded
// payment into line. Body: { payment_method }.
exports.rebillOrder = (req, res) => {

    orderModel.rebillOrder(
        req.params.id,
        req.user.restaurant_id,
        req.body.payment_method,
        (err, result) => {

            if (err) return error(res, err.message, 500);

            const delta = `${result.difference < 0 ? "-" : "+"}₹${Math.abs(result.difference).toFixed(2)}`;

            auditLog.log(
                req.user,
                "Billing",
                "Bill Corrected",
                `Order #${req.params.id}: total ₹${result.previousTotal.toFixed(2)} → ` +
                `₹${result.newTotal.toFixed(2)} (${delta}), reprinted by ${req.user.username}`
            );

            return success(res, "Bill corrected.", result);

        }
    );

};

// PUT /api/orders/:id/charges — store the per-bill charges the cashier picked on
// a counter/takeaway order and recompute its grand_total, before payment.
// Only name/type/amount are read; the rupee value is resolved server-side, so a
// charge cannot be worth whatever the screen claims. Returns the new grand_total.
exports.setOrderCharges = (req, res) => {

    const charges = Array.isArray(req.body.charges) ? req.body.charges : [];

    orderModel.setOrderCharges(
        req.params.id,
        req.user.restaurant_id,
        charges,
        (err, result) => {
            if (err) return error(res, err.message, 400);
            return success(res, "Bill charges applied.", result || null);
        }
    );

};

// GET /api/orders/table/:tableId/items — a table's active (unpaid) items, merged
exports.getTableActiveItems = (req, res) => {

    orderModel.getTableActiveItems(req.params.tableId, req.user.restaurant_id, (err, results) => {

        if (err) return error(res, err.message, 500);

        return success(res, "Table items fetched.", results);

    });

};

// GET /api/orders/:id/items
exports.getOrderDetails = (req, res) => {

    orderModel.getOrderDetails(req.params.id, req.user.restaurant_id, (err, results) => {

        if (err) return error(res, err.message, 500);

        return success(res, "Order items fetched.", results);

    });

};

// PUT /api/orders/:id  — replace the order's items and recompute totals
exports.updateOrder = (req, res) => {

    const restaurantId = req.user.restaurant_id;
    const orderId = req.params.id;
    const { items } = req.body;

    if (!items || items.length === 0) {
        return error(res, "Order must contain at least one item.", 400);
    }

    // Re-price from menu_items, exactly as createOrder does — an edit must not
    // be a way around the price the menu says.
    orderModel.priceCartItems(items, restaurantId, (err, pricedItems) => {

        if (err) return error(res, err.message, 400);

        getRates(restaurantId, (err, rates) => {

        if (err) return error(res, err.message, 500);

        const totals = computeTotals(pricedItems, rates);

        orderModel.updateOrderTotals(orderId, restaurantId, totals, (err) => {

            if (err) return error(res, err.message, 500);

            orderModel.deleteOrderItems(orderId, restaurantId, (err) => {

                if (err) return error(res, err.message, 500);

                orderModel.createOrderItems(pricedItems, orderId, (err) => {

                    if (err) return error(res, err.message, 500);

                    // If this order was already (fully or partly) paid, bring the
                    // recorded payment and the order's paid-status back into line
                    // with the new total. For an unpaid running order this is a
                    // no-op. Best-effort: a hiccup here must not fail the edit.
                    orderModel.reconcilePaymentAfterEdit(orderId, restaurantId, (reErr, recon) => {
                        if (reErr) {
                            console.error("Payment reconcile after edit failed:", reErr.message);
                            return success(res, "Order updated successfully.");
                        }
                        return success(res, "Order updated successfully.", recon || null);
                    });

                });

            });

        });

        });

    });

};

// DELETE /api/orders/:id  — soft cancel
exports.cancelOrder = (req, res) => {

    orderModel.cancelOrder(req.params.id, req.user.restaurant_id, (err) => {

        if (err) return error(res, err.message, 500);

        return success(res, "Order cancelled successfully.");

    });

};
