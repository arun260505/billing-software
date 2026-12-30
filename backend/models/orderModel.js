const db = require("../config/db");
const { totalsFromSubtotal, resolveCharges, resolveDiscount, money, ROLES } = require("../utils/billing");
const { getAutoCharges } = require("../utils/billingCharges");
const generateOrderNumber = require("../utils/orderNumber");
const notify = require("./notificationModel");

/*
| Recomputing an order's totals needs three things: its remaining subtotal, the
| charges its restaurant applies to every bill of that order type (GST, service
| charge, a standing packing fee), and the per-bill charges the cashier already
| picked for it. This wraps that so every recompute path agrees — a bill must
| total the same whether it was just created, edited down to one item, or
| reprinted.
*/
const totalsForOrder = (orderId, restaurantId, subtotal, callback) => {

    db.query(
        "SELECT order_type, discount, discount_percent FROM orders WHERE id = ? AND restaurant_id = ? LIMIT 1",
        [orderId, restaurantId],
        (err, orderRows) => {
            if (err) return callback(err);
            const row = (orderRows && orderRows[0]) || {};
            const orderType = row.order_type || "Dine-In";

          // The discount is worked out on the DISCOUNTABLE goods — every line
          // except those the desk kept at full price (order_items.no_discount).
          // With no excluded line this equals the subtotal, so an ordinary bill
          // is unaffected.
          db.query(
            "SELECT COALESCE(SUM(total), 0) AS d FROM order_items WHERE order_id = ? AND no_discount = 0",
            [orderId],
            (dErr, dRows) => {
              if (dErr) return callback(dErr);
              const discountable = (dRows && dRows[0]) ? Number(dRows[0].d) : subtotal;

              // An edit keeps the bill's discount: a percentage is re-taken off the
              // discountable goods; a flat amount stays, but never above them.
              const discount = resolveDiscount(discountable, {
                percent: row.discount_percent,
                amount: row.discount
              });

              getAutoCharges(restaurantId, orderType, (err, autoCharges) => {
                // getAutoCharges never errors — it bills the goods rather than
                // failing a sale — but keep the guard honest.
                if (err) return callback(err);

                db.query(
                    "SELECT charge_name, amount FROM order_charges WHERE order_id = ?",
                    [orderId],
                    (err, chargeRows) => {
                        if (err) return callback(err);
                        // Stored charges are already resolved to rupees and carry
                        // no role, so they total as ordinary charges.
                        callback(null, totalsFromSubtotal(
                            subtotal,
                            [...autoCharges, ...(chargeRows || [])],
                            discount
                        ));
                    }
                );
              });
            }
          );
        }
    );
};

// Get all orders (tenant-scoped)
const getAllOrders = (restaurantId, callback) => {

    const sql = `
        SELECT
            o.*,
            c.customer_name,
            c.mobile AS customer_mobile,
            dt.table_name,
            u.full_name AS employee_name,
            st.full_name AS stylist_name
        FROM orders o
        LEFT JOIN customers c ON o.customer_id = c.id
        LEFT JOIN dining_tables dt ON o.table_id = dt.id
        LEFT JOIN users u ON o.employee_id = u.id
        LEFT JOIN users st ON o.stylist_id = st.id
        WHERE o.restaurant_id = ? AND o.deleted_at IS NULL
        ORDER BY o.created_at DESC
    `;

    db.query(sql, [restaurantId], callback);
};

// Get order by ID (tenant-scoped)
const getOrderById = (id, restaurantId, callback) => {

    const sql = `
        SELECT *
        FROM orders
        WHERE id = ? AND restaurant_id = ? AND deleted_at IS NULL
    `;

    db.query(sql, [id, restaurantId], callback);
};

/*
| Look up the real menu price for a cart, scoped to the restaurant.
|
| The cart arrives from a browser or an APK, so the price it carries is a
| suggestion, not a fact — a tampered client could post price: 0 and the till
| would print (and bank) a free bill. addBillItem already priced its item from
| menu_items; this does the same for a whole cart so order creation agrees.
|
| Callback gets (err, pricedItems). An item whose menu_item_id does not belong
| to this restaurant is an error, not a silently-dropped line.
*/
const priceCartItems = (items, restaurantId, callback) => {

    const cart = Array.isArray(items) ? items : [];
    if (cart.length === 0) return callback(null, []);

    const ids = [...new Set(cart.map((it) => it.menu_item_id).filter((v) => v != null))];
    if (ids.length === 0) return callback(new Error("Order has no valid menu items."));

    db.query(
        "SELECT id, price FROM menu_items WHERE id IN (?) AND restaurant_id = ?",
        [ids, restaurantId],
        (err, rows) => {

            if (err) return callback(err);

            const priceById = new Map(rows.map((r) => [Number(r.id), Number(r.price)]));

            const priced = [];
            for (const it of cart) {
                const price = priceById.get(Number(it.menu_item_id));
                if (price === undefined) {
                    return callback(new Error("Menu item not found on this menu."));
                }
                const qty = Math.max(1, Number(it.quantity) || 1);
                priced.push({
                    menu_item_id: it.menu_item_id,
                    quantity: qty,
                    price,
                    total: money(price * qty),
                    notes: it.notes || null,
                    // Per-service stylist (salon); carried into order_items.
                    stylist_id: it.stylist_id || null,
                    // Salon per-service discount exclusion; carried into order_items
                    // and used to pick the bill's discountable goods.
                    no_discount: it.no_discount ? 1 : 0
                });
            }

            callback(null, priced);
        }
    );

};

// Create order (restaurant_id + employee_id set by controller from JWT)
const createOrder = (order, callback) => {

    const sql = `
        INSERT INTO orders
        (
            restaurant_id,
            customer_id,
            table_id,
            employee_id,
            stylist_id,
            order_number,
            order_type,
            source,
            customer_phone,
            cust_name,
            order_status,
            subtotal,
            discount,
            discount_percent,
            tax,
            service_charge,
            grand_total,
            payment_status,
            notes,
            no_kitchen,
            customer_address,
            customer_locality,
            online_receipt
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;

    db.query(sql, [
        order.restaurant_id,
        order.customer_id,
        order.table_id,
        order.employee_id,
        order.stylist_id || null,
        order.order_number,
        order.order_type,
        order.source || null,
        order.customer_phone || null,
        order.cust_name || null,
        order.order_status,
        order.subtotal,
        order.discount || 0,
        order.discount_percent ?? null,
        order.tax,
        order.service_charge || 0,
        order.grand_total,
        order.payment_status,
        order.notes,
        order.no_kitchen ? 1 : 0,
        // Phone-order delivery details (both optional). Saved so a returning
        // number auto-fills them next time, and printed on the bill.
        order.customer_address || null,
        order.customer_locality || null,
        // Verbatim captured online slip (Swiggy/Zomato/Ownly). NULL for normal
        // bills. A LOCAL-only column on the till — the up-sync drops it if the
        // cloud table doesn't carry it (syncEngine allowedColumns), so this never
        // breaks sync whether or not the cloud has the column yet.
        order.online_receipt || null
    ], callback);
};

// Delete order (tenant-scoped)
const deleteOrder = (id, restaurantId, callback) => {

    // Soft delete so the removal syncs to the cloud.
    db.query(
        "UPDATE orders SET deleted_at = NOW() WHERE id=? AND restaurant_id=? AND deleted_at IS NULL",
        [id, restaurantId],
        callback
    );

};

// Invoice header (tenant-scoped)
const getInvoiceByOrderId = (orderId, restaurantId, callback) => {

    const sql = `
        SELECT
            o.id,
            o.order_number,
            o.order_type,
            o.order_status,
            o.payment_status,
            o.subtotal,
            o.tax,
            o.discount,
            o.discount_percent,
            o.grand_total,
            o.created_at,
            r.restaurant_name,
            r.address,
            r.mobile,
            c.customer_name,
            c.mobile AS customer_mobile,
            dt.table_name,
            u.full_name AS employee_name
        FROM orders o
        LEFT JOIN restaurants r ON o.restaurant_id = r.id
        LEFT JOIN customers c ON o.customer_id = c.id
        LEFT JOIN dining_tables dt ON o.table_id = dt.id
        LEFT JOIN users u ON o.employee_id = u.id
        WHERE o.id = ? AND o.restaurant_id = ?
    `;

    db.query(sql, [orderId, restaurantId], callback);

};

// Invoice line items (tenant-scoped via parent order)
const getInvoiceItems = (orderId, restaurantId, callback) => {

    const sql = `
        SELECT
            oi.quantity,
            oi.price,
            oi.total,
            mi.item_name,
            oi.stylist_id,
            su.full_name AS stylist_name
        FROM order_items oi
        INNER JOIN menu_items mi ON oi.menu_item_id = mi.id
        INNER JOIN orders o ON oi.order_id = o.id
        LEFT JOIN users su ON su.id = oi.stylist_id
        WHERE oi.order_id = ? AND o.restaurant_id = ?
    `;

    db.query(sql, [orderId, restaurantId], callback);

};

// The table's current OPEN order (the one a new waiter send accumulates onto),
// or null if the table has none open. Oldest-first so a table keeps ONE order.
const getOpenOrderForTable = (tableId, restaurantId, callback) => {
    db.query(
        `SELECT id, order_number FROM orders
         WHERE restaurant_id = ? AND table_id = ? AND deleted_at IS NULL
           AND order_status IN ('Pending','Preparing','Ready','Served')
         ORDER BY id ASC LIMIT 1`,
        [restaurantId, tableId],
        (err, rows) => {
            if (err) return callback(err);
            callback(null, rows && rows[0] ? rows[0] : null);
        }
    );
};

// Add a fresh waiter send's amounts onto an existing open order (tenant-scoped).
// Percentage GST/service are linear, so summing per-send equals taxing the whole
// order once. New items are unserved, so a Served/Ready order goes back to Preparing.
const addOrderTotals = (orderId, restaurantId, add, callback) => {
    db.query(
        `UPDATE orders
         SET subtotal = subtotal + ?, tax = tax + ?, service_charge = service_charge + ?,
             grand_total = grand_total + ?,
             order_status = CASE WHEN order_status IN ('Served','Ready') THEN 'Preparing' ELSE order_status END
         WHERE id = ? AND restaurant_id = ?`,
        [Number(add.subtotal) || 0, Number(add.tax) || 0, Number(add.service_charge) || 0,
         Number(add.grand_total) || 0, orderId, restaurantId],
        callback
    );
};

const createOrderItems = (items, orderId, callback) => {

    if (!items || items.length === 0) {
        return callback(null);
    }

    const values = items.map(item => [
        orderId,
        item.menu_item_id,
        item.quantity,
        item.price,
        item.total,
        item.notes || null,
        // Per-service stylist (salon). NULL keeps the bill's stylist for that line.
        item.stylist_id || null,
        // Salon "Selected services" discount mode: 1 keeps this line at full
        // price while the rest of the bill is discounted. 0 (default) = normal.
        item.no_discount ? 1 : 0
    ]);

    const sql = `
        INSERT INTO order_items
        (order_id, menu_item_id, quantity, price, total, notes, stylist_id, no_discount)
        VALUES ?
    `;

    db.query(sql, [values], callback);

};

// Reduce stock for any sold PRODUCTS on an order — order_items whose menu_item is
// a mirror of an inventory item (menu_items.inventory_item_id set). Each records
// an "Out" movement so it's on the stock log. Best-effort: a stock hiccup must
// never fail the sale, so the caller ignores errors here.
const deductProductStock = (orderId, restaurantId, userId, callback) => {
    const findSql = `
        SELECT mi.inventory_item_id AS invId, SUM(oi.quantity) AS qty
        FROM order_items oi
        JOIN menu_items mi ON mi.id = oi.menu_item_id
        WHERE oi.order_id = ? AND mi.inventory_item_id IS NOT NULL
        GROUP BY mi.inventory_item_id`;
    db.query(findSql, [orderId], (err, rows) => {
        if (err || !rows || rows.length === 0) return callback(err || null);
        let i = 0;
        const next = () => {
            if (i >= rows.length) return callback(null);
            const { invId, qty } = rows[i++];
            // Read the item first so we know the before/after quantity and can
            // raise a low-stock alert if this sale crosses the reorder level.
            db.query(
                "SELECT id, item_name, unit, quantity, min_quantity FROM inventory_items WHERE id = ? AND restaurant_id = ?",
                [invId, restaurantId],
                (eSel, itemRows) => {
                    if (eSel) return callback(eSel);
                    const item = itemRows && itemRows[0];
                    if (!item) return next(); // item removed — skip
                    const before = Number(item.quantity);
                    const after = Math.max(before - Number(qty), 0);

                    db.query(
                        "UPDATE inventory_items SET quantity = ? WHERE id = ? AND restaurant_id = ?",
                        [after, invId, restaurantId],
                        (e) => {
                            if (e) return callback(e);
                            db.query(
                                `INSERT INTO inventory_movements
                                    (restaurant_id, inventory_item_id, movement_type, quantity, balance_after, note, created_by)
                                 VALUES (?, ?, 'Out', ?, ?, 'Sold on bill', ?)`,
                                [restaurantId, invId, qty, after, userId || null],
                                (e2) => {
                                    if (e2) return callback(e2);
                                    // Fire-and-forget: never blocks or fails the sale.
                                    notify.lowStockIfCrossed(restaurantId, item, before, after);
                                    next();
                                }
                            );
                        }
                    );
                }
            );
        };
        next();
    });
};

// Update a table's status (tenant-scoped)
const updateTableStatus = (tableId, restaurantId, status, callback) => {

    db.query(
        "UPDATE dining_tables SET status = ? WHERE id = ? AND restaurant_id = ?",
        [status, tableId, restaurantId],
        callback
    );

};

// ---------------------------------------------------------------------------
// Waiter ordering support (tenant-scoped)
// ---------------------------------------------------------------------------

// Active/running orders for the waiter board
const getRunningOrders = (restaurantId, employeeId, callback) => {

    // Waiters only see the orders they took in their running-orders notification;
    // cashiers/admins see every table's running orders so they can print bills.
    const waiterFilter = employeeId ? "AND o.employee_id = ?" : "";
    const params = employeeId ? [restaurantId, employeeId] : [restaurantId];

    const sql = `
        SELECT
            o.id,
            o.order_number,
            o.employee_id,
            u.full_name AS employee_name,
            u.role      AS employee_role,
            o.table_id,
            dt.table_name,
            (SELECT COALESCE(SUM(oi.quantity), 0)
             FROM order_items oi
             WHERE oi.order_id = o.id) AS total_items,
            o.grand_total,
            o.order_status AS status,
            o.created_at
        FROM orders o
        LEFT JOIN dining_tables dt ON o.table_id = dt.id
        LEFT JOIN users u ON u.id = o.employee_id
        WHERE o.restaurant_id = ?
          AND o.order_status IN ('Pending','Preparing','Ready')
          ${waiterFilter}
        ORDER BY o.created_at DESC
    `;

    db.query(sql, params, callback);

};

// Line items for one order (tenant-scoped via parent order)
const getOrderDetails = (orderId, restaurantId, callback) => {

    const sql = `
        SELECT
            oi.id,
            oi.menu_item_id,
            mi.item_name,
            -- For an online line, oi.notes holds the EXACT slip name; the UI shows
            -- it in place of the menu name for Swiggy/Zomato/Ownly bills.
            oi.notes AS line_name,
            oi.quantity,
            oi.price,
            oi.total,
            oi.stylist_id,
            su.full_name AS stylist_name
        FROM order_items oi
        INNER JOIN menu_items mi ON oi.menu_item_id = mi.id
        INNER JOIN orders o ON oi.order_id = o.id
        LEFT JOIN users su ON su.id = oi.stylist_id
        WHERE oi.order_id = ? AND o.restaurant_id = ?
    `;

    db.query(sql, [orderId, restaurantId], callback);

};

// Update an order's totals (tenant-scoped)
const updateOrderTotals = (orderId, restaurantId, totals, callback) => {

    const sql = `
        UPDATE orders
        SET subtotal = ?, tax = ?, service_charge = ?, charges_total = ?, grand_total = ?
        WHERE id = ? AND restaurant_id = ?
    `;

    db.query(
        sql,
        [
            totals.subtotal,
            totals.tax,
            totals.service_charge || 0,
            totals.charges_total || 0,
            totals.grand_total,
            orderId,
            restaurantId
        ],
        callback
    );

};

// Replace an order's items: delete existing then re-insert (only if the order
// belongs to this tenant).
const deleteOrderItems = (orderId, restaurantId, callback) => {

    const sql = `
        DELETE oi FROM order_items oi
        INNER JOIN orders o ON oi.order_id = o.id
        WHERE oi.order_id = ? AND o.restaurant_id = ?
    `;

    db.query(sql, [orderId, restaurantId], callback);

};

// Soft-cancel an order (tenant-scoped). Also FREES its table when that was the
// table's last active order — otherwise a cancelled bill left the table stuck in
// Occupied/Billing with a "Bill T<n>" that has nothing to print, and only a
// direct database fix could clear it.
const cancelOrder = (orderId, restaurantId, callback) => {

    const dbp = db.promise();
    (async () => {
        const [[ord]] = await dbp.query(
            "SELECT table_id FROM orders WHERE id=? AND restaurant_id=?",
            [orderId, restaurantId]
        );

        await dbp.query(
            "UPDATE orders SET order_status='Cancelled' WHERE id=? AND restaurant_id=?",
            [orderId, restaurantId]
        );

        // If this order was on a table and the table now has no other active order,
        // free it so the stuck "Bill T<n>" clears.
        if (ord && ord.table_id) {
            const [[left]] = await dbp.query(
                `SELECT COUNT(*) AS n FROM orders
                 WHERE table_id=? AND restaurant_id=? AND deleted_at IS NULL
                   AND order_status IN ('Pending','Preparing','Ready','Served')`,
                [ord.table_id, restaurantId]
            );
            if (Number(left.n) === 0) {
                await dbp.query(
                    "UPDATE dining_tables SET status='Available', current_bill=0 WHERE id=? AND restaurant_id=?",
                    [ord.table_id, restaurantId]
                );
            }
        }
    })()
        .then(() => callback(null))
        .catch((e) => callback(e));

};

// A table's items across ALL its active (unpaid) orders — Pending..Served,
// excluding Completed/Cancelled. Merged by item for a read-only summary.
const getTableActiveItems = (tableId, restaurantId, callback) => {

    // Per order-item rows (each has its own served flag) so items can be
    // marked served individually.
    const sql = `
        SELECT
            oi.id,
            mi.item_name,
            oi.quantity,
            oi.price,
            oi.served
        FROM order_items oi
        INNER JOIN orders o ON oi.order_id = o.id
        INNER JOIN menu_items mi ON oi.menu_item_id = mi.id
        WHERE o.table_id = ? AND o.restaurant_id = ?
          AND o.order_status IN ('Pending','Preparing','Ready','Served')
        ORDER BY oi.id ASC
    `;

    db.query(sql, [tableId, restaurantId], callback);

};

// Mark one order Served (waiter delivered it) — leaves the kitchen display.
const markServed = (orderId, restaurantId, callback) => {

    // Marking a whole order served (from the waiter's notification) must ALSO flag
    // every line item as served — otherwise the cashier's "all items served" check
    // stays locked even though the waiter already delivered the food.
    db.query(
        `UPDATE order_items oi
         INNER JOIN orders o ON oi.order_id = o.id
         SET oi.served = 1
         WHERE o.id = ? AND o.restaurant_id = ?`,
        [orderId, restaurantId],
        (err) => {
            if (err) return callback(err);

            db.query(
                `UPDATE orders SET order_status='Served'
                 WHERE id=? AND restaurant_id=?
                   AND order_status IN ('Pending','Preparing','Ready')`,
                [orderId, restaurantId],
                callback
            );
        }
    );

};

// Mark a single order-item served; if all items in its order are then served,
// the order itself becomes Served (and drops off the kitchen display).
const markItemServed = (itemId, restaurantId, callback) => {

    db.query(
        `UPDATE order_items oi
         INNER JOIN orders o ON oi.order_id = o.id
         SET oi.served = 1
         WHERE oi.id = ? AND o.restaurant_id = ?`,
        [itemId, restaurantId],
        (err) => {
            if (err) return callback(err);

            db.query(
                `SELECT o.id AS orderId,
                        SUM(oi2.served = 0) AS unserved
                 FROM order_items oi
                 INNER JOIN orders o ON oi.order_id = o.id
                 INNER JOIN order_items oi2 ON oi2.order_id = o.id
                 WHERE oi.id = ? AND o.restaurant_id = ?
                 GROUP BY o.id`,
                [itemId, restaurantId],
                (err, rows) => {
                    if (err) return callback(err);
                    if (!rows.length) return callback(null);

                    if (Number(rows[0].unserved) === 0) {
                        db.query(
                            `UPDATE orders SET order_status='Served'
                             WHERE id=? AND restaurant_id=?
                               AND order_status IN ('Pending','Preparing','Ready')`,
                            [rows[0].orderId, restaurantId],
                            callback
                        );
                    } else {
                        callback(null);
                    }
                }
            );
        }
    );

};

// Mark all of a table's active orders Served (waiter delivered the table's food).
// Flags every line item served too, so the cashier's all-items-served billing
// check can pass after the waiter marks the table served.
const markTableServed = (tableId, restaurantId, callback) => {

    db.query(
        `UPDATE order_items oi
         INNER JOIN orders o ON oi.order_id = o.id
         SET oi.served = 1
         WHERE o.table_id=? AND o.restaurant_id=?
           AND o.order_status IN ('Pending','Preparing','Ready')`,
        [tableId, restaurantId],
        (err) => {
            if (err) return callback(err);

            db.query(
                `UPDATE orders SET order_status='Served'
                 WHERE table_id=? AND restaurant_id=?
                   AND order_status IN ('Pending','Preparing','Ready')`,
                [tableId, restaurantId],
                callback
            );
        }
    );

};

// Settle a table: mark all its active orders Completed/Paid, record a payment
// against each, and free the table.
//
// The payment row is what makes a settled bill auditable — before it existed the
// cashier picked Cash/Card/UPI, it was printed on the receipt and then thrown
// away, so dine-in revenue never reached the payments table at all.
// Settle a table: mark all its active orders Completed/Paid, record payment(s)
// against each, and free the table.
//
// `payments` is an array of { method, amount } supporting split payments. For a
// single payment, pass [{ method, amount: null }] and the full total is used.
//
// The payment row is what makes a settled bill auditable — before it existed the
// cashier picked Cash/Card/UPI, it was printed on the receipt and then thrown
// away, so dine-in revenue never reached the payments table at all.
/*
| Persist the per-bill charges the cashier picked at settle time.
|
| They are charges on the BILL, not on any one order, so they are stored
| against the table's first order and rolled into its grand_total. That keeps
| the invariant the rest of the system relies on: an order's grand_total is the
| whole amount owed for it, so payments reconcile and reports that sum
| grand_total no longer under-report what was taken.
|
| Percentage charges resolve against the table's combined goods subtotal, the
| same basis the cashier screen has always shown.
*/
const applyBillCharges = (orders, restaurantId, charges, callback) => {

    if (!orders.length) return callback(null);

    // Ordinary charges only. Tax and service rows are applied automatically from
    // the restaurant's charge list and already sit in orders.tax /
    // orders.service_charge — storing one here too would bill it twice.
    // Resolved against the goods after any discount — the same base the bill's
    // tax and the screen's chips use.
    const resolved = resolveCharges(
        charges,
        orders.reduce((s, o) => s + Number(o.subtotal || 0) - Number(o.discount || 0), 0)
    ).filter((c) => c.charge_role === ROLES.CHARGE);

    const target = orders[0];

    // Always clear first: settling is the one moment charges are fixed, and a
    // retried settle must not stack a second copy of them onto the order.
    db.query("DELETE FROM order_charges WHERE order_id = ?", [target.id], (err) => {
        if (err) return callback(err);

        const finish = (chargesTotal) => {
            target.grand_total = money(
                Number(target.grand_total || 0) -
                Number(target.charges_total || 0) +
                chargesTotal
            );
            db.query(
                `UPDATE orders SET charges_total = ?, grand_total = ?
                 WHERE id = ? AND restaurant_id = ?`,
                [chargesTotal, target.grand_total, target.id, restaurantId],
                (err) => {
                    if (err) return callback(err);
                    target.charges_total = chargesTotal;
                    callback(null);
                }
            );
        };

        if (!resolved.length) return finish(0);

        db.query(
            "INSERT INTO order_charges (order_id, charge_name, amount) VALUES ?",
            [resolved.map((c) => [target.id, c.charge_name, c.amount])],
            (err) => {
                if (err) return callback(err);
                finish(money(resolved.reduce((s, c) => s + c.amount, 0)));
            }
        );
    });

};

const settleTable = (tableId, restaurantId, payments, employeeId, finalTotal, charges, callback) => {

    // Block settling if ANY item on the table's active orders is not yet served.
    db.query(
        `SELECT COUNT(*) AS unserved
         FROM order_items oi
         INNER JOIN orders o ON oi.order_id = o.id
         WHERE o.table_id=? AND o.restaurant_id=?
           AND o.order_status IN ('Pending','Preparing','Ready','Served')
           AND oi.served = 0`,
        [tableId, restaurantId],
        (err, rows) => {
            if (err) return callback(err);

            if (rows[0] && Number(rows[0].unserved) > 0) {
                return callback(new Error(
                    `Cannot generate the bill: ${Number(rows[0].unserved)} item(s) not yet served. ` +
                    `Mark all items as served before billing.`
                ));
            }

            // Grab the orders first — after the UPDATE they no longer match "active".
            // order_number comes back so the receipt can print the bill's real
            // number: the till was inventing a "TBL-<table>-<clock>" string that
            // matched nothing in the database and differed on every reprint.
            // Ordered so orders[0] is stable — it is the one charges attach to
            // and the one whose number identifies the bill.
            db.query(
                `SELECT id, order_number, subtotal, discount, tax, service_charge, charges_total, grand_total FROM orders
                 WHERE table_id=? AND restaurant_id=?
                   AND order_status IN ('Pending','Preparing','Ready','Served')
                 ORDER BY id`,
                [tableId, restaurantId],
                (err, orders) => {
                    if (err) return callback(err);

                    // No open order left = the table was already billed, or its order
                    // was cancelled out from under a stale "Bill T<n>". FREE the table
                    // here too so a stuck billing chip clears from the settle screen
                    // (belt-and-suspenders alongside cancelOrder freeing it), instead
                    // of stranding the cashier with a bill that has nothing to print.
                    if (!orders || orders.length === 0) {
                        return db.query(
                            "UPDATE dining_tables SET status='Available', current_bill=0 WHERE id=? AND restaurant_id=?",
                            [tableId, restaurantId],
                            () => callback(new Error("This table had no open items — it's now cleared and free. Refresh."))
                        );
                    }

                    // Fix the per-bill charges onto the order before anything is
                    // totalled, so grand_total is the whole amount owed and the
                    // payment lines below reconcile against it exactly.
                    applyBillCharges(orders, restaurantId, charges, (err) => {
                    if (err) return callback(err);

                    const billTotal = money(
                        orders.reduce((s, o) => s + Number(o.grand_total || 0), 0)
                    );

                    // Money ALREADY taken on this table's orders before this settle —
                    // an advance, or a bill already paid once on another screen (e.g.
                    // the Bill-Only / Counter screen). settleTable used to record a
                    // fresh payment for the WHOLE bill regardless, so an order that was
                    // already (partly) paid ended up OVER-collected — the recorded
                    // payments exceeded the bill and the dashboard's Collection ran
                    // ahead of Sales. We now settle only the OUTSTANDING balance, so
                    // nothing is ever charged twice.
                    const settleOrderIds = orders.map((o) => o.id);
                    db.query(
                        `SELECT order_id, IFNULL(SUM(amount),0) AS paid FROM payments
                         WHERE order_id IN (?) AND payment_status='Success' AND deleted_at IS NULL
                         GROUP BY order_id`,
                        [settleOrderIds],
                        (paidErr, paidRows) => {
                            if (paidErr) return callback(paidErr);

                            const paidByOrder = {};
                            (paidRows || []).forEach((r) => { paidByOrder[r.order_id] = money(Number(r.paid)); });
                            const alreadyPaid = money(orders.reduce((s, o) => s + (paidByOrder[o.id] || 0), 0));

                    // finalTotal is what the cashier saw on screen. It should now
                    // equal billTotal, since charges are part of grand_total.
                    //
                    // A table with several orders is taxed per order, while the
                    // screen taxes the combined subtotal once, so the two can
                    // legitimately land a paisa apart. Refusing a sale over that
                    // would be far worse than the discrepancy, so small drift is
                    // tolerated and the stored total wins. A real disagreement
                    // (items changed under the cashier) still stops the settle.
                    const ROUNDING_TOLERANCE = 1;
                    if (finalTotal != null &&
                        Math.abs(money(Number(finalTotal)) - billTotal) > ROUNDING_TOLERANCE) {
                        return callback(new Error(
                            `The bill on screen (${money(Number(finalTotal)).toFixed(2)}) does not match ` +
                            `the recorded total (${billTotal.toFixed(2)}). Reopen the bill and try again.`
                        ));
                    }

                    // Collect only what is still owed; the earlier payment stays.
                    const payTotal = money(billTotal - alreadyPaid);

                    // Build the payment lines. When something was already paid, the
                    // screen still sends the FULL total, so those amounts can't be
                    // trusted — record ONE line for the balance using the method the
                    // cashier picked (or nothing at all if the advance already covers
                    // the bill). With nothing paid yet, keep the original behaviour.
                    let lines;
                    if (alreadyPaid > 0.001) {
                        lines = payTotal > 0.001
                            ? [{ method: (payments[0] && payments[0].method) || "Cash", amount: payTotal }]
                            : [];
                    } else {
                        lines = payments.map((p) => ({
                            method: p.method || "Cash",
                            amount: p.amount == null ? null : money(Number(p.amount))
                        }));
                        const hasExplicitAmounts = lines.some((l) => l.amount != null);
                        const splitSum = money(lines.reduce((s, l) => s + (l.amount || 0), 0));
                        if (hasExplicitAmounts && money(splitSum) !== payTotal) {
                            return callback(new Error(
                                `Split payment amounts (${splitSum.toFixed(2)}) do not match the bill total (${payTotal.toFixed(2)}).`
                            ));
                        }
                        // A single line with no amount → pay the full total with it.
                        if (lines.length === 1 && lines[0].amount == null) {
                            lines[0].amount = payTotal;
                        }
                    }

                    db.query(
                        `UPDATE orders
                         SET order_status='Completed', payment_status='Paid'
                         WHERE table_id=? AND restaurant_id=?
                           AND order_status IN ('Pending','Preparing','Ready','Served')`,
                        [tableId, restaurantId],
                        (err) => {
                            if (err) return callback(err);

                            // Distribute the payment lines across the table's orders.
                            // Each order has a grand_total; a line can span multiple
                            // orders (and an order can be paid by multiple lines). Seed
                            // each order's remaining NET of what it was already paid, so
                            // the balance lines cover exactly what is still owed.
                            orders.forEach((o) => { o.remaining = money(Number(o.grand_total) - (paidByOrder[o.id] || 0)); });

                            const recordOrders = () => {

                                // Ensure every order's grand_total got covered before
                                // freeing the table.
                                const anyUnpaid = orders.some((o) => money(o.remaining) !== 0);
                                if (anyUnpaid) {
                                    return callback(new Error(
                                        "Payment distribution did not cover all orders."
                                    ));
                                }

                                // ── Consolidate the table's orders into ONE bill ──
                                // A waiter's repeated sends each made a separate order
                                // row, so Recent Bills showed a fragment per send. Move
                                // every send's items and payments onto the FIRST order,
                                // give it the whole table's totals, and soft-delete the
                                // extra rows — one bill, all items, all totals intact.
                                // Best-effort: it runs AFTER payment is recorded, so a
                                // hiccup here can never undo the sale (the bill would
                                // just stay split, exactly like before this change).
                                const primary = orders[0];
                                const secondaryIds = orders.slice(1).map((o) => o.id);
                                const dbp = db.promise();
                                const consolidate = async () => {
                                    if (!primary || secondaryIds.length === 0) return;
                                    await dbp.query("UPDATE order_items SET order_id=? WHERE order_id IN (?)", [primary.id, secondaryIds]);
                                    await dbp.query("UPDATE payments SET order_id=? WHERE order_id IN (?)", [primary.id, secondaryIds]);
                                    const sum = (f) => orders.reduce((s, o) => s + Number(o[f] || 0), 0);
                                    await dbp.query(
                                        `UPDATE orders SET subtotal=?, discount=?, tax=?, service_charge=?, charges_total=?, grand_total=?
                                         WHERE id=? AND restaurant_id=?`,
                                        [money(sum("subtotal")), money(sum("discount")), money(sum("tax")),
                                         money(sum("service_charge")), money(sum("charges_total")), billTotal, primary.id, restaurantId]
                                    );
                                    await dbp.query("UPDATE orders SET deleted_at=NOW() WHERE id IN (?) AND restaurant_id=?", [secondaryIds, restaurantId]);
                                };

                                consolidate()
                                    .catch((e) => console.error("Bill consolidation warning (sale is safe):", e.message))
                                    .then(() => {
                                        // NOTE: braces here are REQUIRED. Returning the
                                        // callback-style db.query() (a mysql2 thenable)
                                        // from .then made the Promise try to resolve it,
                                        // mysql2 threw "await on a non-promise query", and
                                        // the server CRASHED on every table settle.
                                        db.query(
                                            "UPDATE dining_tables SET status='Available', current_bill=0 WHERE id=? AND restaurant_id=?",
                                            [tableId, restaurantId],
                                            (err) => {
                                                if (err) return callback(err);
                                                // Hand back the bill's identity so the
                                                // receipt prints the stored number and a
                                                // reprint carries the same one.
                                                callback(null, {
                                                    order_id: primary ? primary.id : null,
                                                    order_number: primary ? primary.order_number : null,
                                                    order_count: orders.length,
                                                    grand_total: billTotal
                                                });
                                            }
                                        );
                                    });
                            };

                            // attrLine(msg, amountLeft, nextOrderIdx, allDone)
                            const attrLine = (line, amountLeft, orderIdx, allDone) => {
                                if (amountLeft <= 0) return allDone();   // this line fully placed

                                // Find the next order that still owes money.
                                let oi = orderIdx;
                                while (oi < orders.length && money(orders[oi].remaining) === 0) oi++;
                                if (oi >= orders.length) return allDone();   // no more orders to charge

                                const owed = money(orders[oi].remaining);
                                const take = money(Math.min(amountLeft, owed));
                                recordPayment(
                                    orders[oi].id,
                                    restaurantId,
                                    line.method,
                                    take,
                                    `Table settled by employee ${employeeId}`,
                                    (err) => {
                                        if (err) return callback(err);
                                        orders[oi].remaining = money(owed - take);
                                        // Move to that order's next line segment if money remains.
                                        attrLine(line, money(amountLeft - take), oi, allDone);
                                    }
                                );
                            };

                            const recordLines = (li, orderIdx, allDone) => {
                                if (li >= lines.length) return allDone();
                                attrLine(lines[li], money(lines[li].amount || 0), orderIdx, () => {
                                    recordLines(li + 1, orderIdx, allDone);
                                });
                            };

                            recordLines(0, 0, recordOrders);
                        }
                    );
                        }
                    );
                    });
                }
            );
        }
    );

};

// Anandhi two-step billing — the PRINT step. Finalise the per-bill charges and
// the table's total, mark the table "Billing" (shown as "Billed" to staff) and
// hand back the bill number + total to print — WITHOUT taking payment or freeing
// the table. Re-runnable: applyBillCharges clears before it re-applies, so a
// reprint (e.g. after adding an item) never stacks charges. Settlement stays a
// separate step (settleTable) that records payment and frees the table.
const billTable = (tableId, restaurantId, charges, callback) => {

    // Same served-gate as settling: a bill can't print with unserved items.
    db.query(
        `SELECT COUNT(*) AS unserved
         FROM order_items oi
         INNER JOIN orders o ON oi.order_id = o.id
         WHERE o.table_id=? AND o.restaurant_id=?
           AND o.order_status IN ('Pending','Preparing','Ready','Served')
           AND oi.served = 0`,
        [tableId, restaurantId],
        (err, rows) => {
            if (err) return callback(err);
            if (rows[0] && Number(rows[0].unserved) > 0) {
                return callback(new Error(
                    `Cannot print the bill: ${Number(rows[0].unserved)} item(s) not yet served. ` +
                    `Mark all items as served before billing.`
                ));
            }

            db.query(
                `SELECT id, order_number, subtotal, discount, tax, service_charge, charges_total, grand_total FROM orders
                 WHERE table_id=? AND restaurant_id=?
                   AND order_status IN ('Pending','Preparing','Ready','Served')
                 ORDER BY id`,
                [tableId, restaurantId],
                (err, orders) => {
                    if (err) return callback(err);
                    if (!orders || orders.length === 0) {
                        return callback(new Error("This table has no open items to bill."));
                    }

                    // Pin the bill charges onto orders[0] and recompute totals,
                    // exactly as a settle would — so the printed total is the
                    // authoritative one the later settle will collect.
                    applyBillCharges(orders, restaurantId, charges, (err) => {
                        if (err) return callback(err);

                        const billTotal = money(
                            orders.reduce((s, o) => s + Number(o.grand_total || 0), 0)
                        );

                        db.query(
                            "UPDATE dining_tables SET status='Billing', current_bill=? WHERE id=? AND restaurant_id=?",
                            [billTotal, tableId, restaurantId],
                            (err) => {
                                if (err) return callback(err);
                                callback(null, {
                                    order_id: orders[0].id,
                                    order_number: orders[0].order_number,
                                    order_count: orders.length,
                                    grand_total: billTotal
                                });
                            }
                        );
                    });
                }
            );
        }
    );

};

/*
| Fix the per-bill charges the cashier picked onto ONE order and recompute its
| grand_total — the counter / takeaway equivalent of what settleTable does for a
| whole table. A counter order is settled with a plain payment (paymentController),
| so without this the charges picked at the bill screen (a removable parcel fee,
| an opt-in packing charge) would be paid for but never stored on the order, and
| reports summing grand_total would under-count them.
|
| Returns the recomputed grand_total and the order's number so the screen pays
| the authoritative figure and prints the stored bill number.
*/
const setOrderCharges = (orderId, restaurantId, charges, callback) => {

    db.query(
        `SELECT id, order_number, subtotal, discount, charges_total, grand_total
         FROM orders WHERE id=? AND restaurant_id=? AND deleted_at IS NULL LIMIT 1`,
        [orderId, restaurantId],
        (err, rows) => {
            if (err) return callback(err);
            if (!rows.length) return callback(new Error("Order not found."));

            const order = rows[0];

            // applyBillCharges works on an array of a table's orders and pins the
            // charges onto orders[0]; a counter bill is a single order, so pass
            // just this one.
            applyBillCharges([order], restaurantId, charges, (err) => {
                if (err) return callback(err);
                callback(null, {
                    order_id: order.id,
                    order_number: order.order_number,
                    grand_total: money(order.grand_total)
                });
            });
        }
    );

};

// Insert a Success payment for an order, numbered PAY-<date>-NNNN.
const recordPayment = (orderId, restaurantId, method, amount, remarks, callback) => {

    const datePart = new Date().toISOString().split("T")[0].replace(/-/g, "");

    db.query(
        `SELECT payment_number FROM payments
         WHERE restaurant_id=? AND payment_number LIKE ?
         ORDER BY payment_number DESC LIMIT 1`,
        [restaurantId, `PAY-${datePart}-%`],
        (err, rows) => {
            if (err) return callback(err);

            const sequence = rows.length
                ? parseInt(rows[0].payment_number.split("-")[2], 10) + 1
                : 1;

            const paymentNumber = `PAY-${datePart}-${String(sequence).padStart(4, "0")}`;
            const allowed = ["Cash", "Card", "UPI", "Wallet", "Bank Transfer", "Split", "Bharath Pay", "GPay"];

            db.query(
                `INSERT INTO payments
                 (restaurant_id, order_id, payment_number, payment_method, amount, payment_status, remarks)
                 VALUES (?, ?, ?, ?, ?, 'Success', ?)`,
                [
                    restaurantId,
                    orderId,
                    paymentNumber,
                    allowed.includes(method) ? method : "Cash",
                    money(amount),
                    remarks || null
                ],
                callback
            );

        }
    );

};

// Cancel a single order-item before billing (waiter edits the bill). Deletes the
// item, recomputes its order's totals from the remaining items, and cancels the
// whole order if nothing is left. Tenant-scoped throughout.
const removeOrderItem = (itemId, restaurantId, callback) => {

    db.query(
        `SELECT o.id AS orderId
         FROM order_items oi
         INNER JOIN orders o ON oi.order_id = o.id
         WHERE oi.id = ? AND o.restaurant_id = ?`,
        [itemId, restaurantId],
        (err, rows) => {
            if (err) return callback(err);
            if (!rows.length) return callback(null, { affectedRows: 0 });
            const orderId = rows[0].orderId;

            db.query(
                `DELETE oi FROM order_items oi
                 INNER JOIN orders o ON oi.order_id = o.id
                 WHERE oi.id = ? AND o.restaurant_id = ?`,
                [itemId, restaurantId],
                (err) => {
                    if (err) return callback(err);

                    db.query(
                        `SELECT COALESCE(SUM(oi.total), 0) AS subtotal, COUNT(*) AS cnt
                         FROM order_items oi WHERE oi.order_id = ?`,
                        [orderId],
                        (err, sumRows) => {
                            if (err) return callback(err);
                            const cnt = Number(sumRows[0].cnt) || 0;

                            totalsForOrder(orderId, restaurantId, sumRows[0].subtotal, (err, t) => {
                                if (err) return callback(err);
                                const cancelClause = cnt === 0 ? ", order_status='Cancelled'" : "";

                                db.query(
                                    `UPDATE orders
                                     SET subtotal=?, discount=?, tax=?, service_charge=?, charges_total=?, grand_total=?${cancelClause}
                                     WHERE id=? AND restaurant_id=?`,
                                    [t.subtotal, t.discount, t.tax, t.service_charge, t.charges_total, t.grand_total, orderId, restaurantId],
                                    (err) => callback(err, { orderId, remaining: cnt })
                                );
                            });
                        }
                    );
                }
            );
        }
    );

};

// Recompute one order's subtotal/tax/grand_total from its remaining items.
const recomputeOrderTotals = (orderId, restaurantId, callback) => {
    db.query(
        `SELECT COALESCE(SUM(oi.total), 0) AS subtotal
         FROM order_items oi WHERE oi.order_id = ?`,
        [orderId],
        (err, rows) => {
            if (err) return callback(err);
            totalsForOrder(orderId, restaurantId, rows[0].subtotal, (err, t) => {
                if (err) return callback(err);
                db.query(
                    `UPDATE orders SET subtotal=?, discount=?, tax=?, service_charge=?, charges_total=?, grand_total=?
                     WHERE id=? AND restaurant_id=?`,
                    [t.subtotal, t.discount, t.tax, t.service_charge, t.charges_total, t.grand_total, orderId, restaurantId],
                    (err) => callback(err, { orderId, ...t })
                );
            });
        }
    );
};

// Change which stylist is credited with ONE service line (salon). Works after the
// bill is settled too — the earnings board reads order_items.stylist_id. A NULL
// clears it (falls back to the bill's stylist). Validated to a stylist of this salon.
const setItemStylist = (itemId, restaurantId, stylistId, callback) => {
    const apply = () => {
        db.query(
            `UPDATE order_items oi
             INNER JOIN orders o ON oi.order_id = o.id
             SET oi.stylist_id = ?
             WHERE oi.id = ? AND o.restaurant_id = ?`,
            [stylistId || null, itemId, restaurantId],
            (err) => {
                if (err) return callback(err);
                db.query(
                    `SELECT oi.order_id FROM order_items oi
                     INNER JOIN orders o ON oi.order_id = o.id
                     WHERE oi.id = ? AND o.restaurant_id = ? LIMIT 1`,
                    [itemId, restaurantId],
                    (e, rows) => callback(null, { orderId: rows && rows[0] ? rows[0].order_id : null })
                );
            }
        );
    };
    if (!stylistId) return apply();
    // Any active user of this salon is a valid provider — not only role='stylist'.
    // When the receptionist does a service themselves, booking already stores
    // their own id here, so the edit dropdown must accept that same pick.
    db.query(
        "SELECT id FROM users WHERE id = ? AND restaurant_id = ? AND deleted_at IS NULL LIMIT 1",
        [stylistId, restaurantId],
        (err, rows) => {
            if (err) return callback(err);
            if (!rows.length) return callback(new Error("That stylist isn't valid for this salon."));
            apply();
        }
    );
};

// Add an item to a table's bill (item was served but not recorded). Inserted as
// already-served so it never hits the kitchen. Appends to the table's most
// recent active order, or creates a served order if none is open. Tenant-scoped.
const addBillItem = (tableId, restaurantId, menuItemId, quantity, employeeId, callback) => {

    const qty = Math.max(1, Number(quantity) || 1);

    db.query(
        "SELECT price FROM menu_items WHERE id=? AND restaurant_id=?",
        [menuItemId, restaurantId],
        (err, mrows) => {
            if (err) return callback(err);
            if (!mrows.length) return callback(new Error("Menu item not found."));
            const price = Number(mrows[0].price);
            const total = Math.round(price * qty * 100) / 100;

            const insertItem = (orderId) => {
                db.query(
                    `INSERT INTO order_items (order_id, menu_item_id, quantity, price, total, served)
                     VALUES (?, ?, ?, ?, ?, 1)`,
                    [orderId, menuItemId, qty, price, total],
                    (err) => {
                        if (err) return callback(err);
                        recomputeOrderTotals(orderId, restaurantId, callback);
                    }
                );
            };

            db.query(
                `SELECT id FROM orders
                 WHERE table_id=? AND restaurant_id=?
                   AND order_status IN ('Pending','Preparing','Ready','Served')
                 ORDER BY id DESC LIMIT 1`,
                [tableId, restaurantId],
                (err, orows) => {
                    if (err) return callback(err);
                    if (orows.length) return insertItem(orows[0].id);

                    // No open order — create a served one (won't reach the kitchen).
                    // Its number comes from the restaurant's order-number format
                    // generator, exactly like a normal order creation.
                    generateOrderNumber(restaurantId, (err, orderNumber) => {
                        if (err) return callback(err);
                        db.query(
                            `INSERT INTO orders
                             (restaurant_id, customer_id, table_id, employee_id, order_number,
                              order_type, order_status, subtotal, discount, tax, grand_total,
                              payment_status, notes)
                             VALUES (?, NULL, ?, ?, ?, 'Dine-In', 'Served', 0, 0, 0, 0, 'Pending', NULL)`,
                            [restaurantId, tableId, employeeId, orderNumber],
                            (err, res) => {
                                if (err) return callback(err);
                                insertItem(res.insertId);
                            }
                        );
                    });
                }
            );
        }
    );

};

// Set one order-item's quantity while editing the bill (does NOT touch order
// status, so it never creates a new kitchen ticket). Recomputes the order's
// totals. A quantity of 0 or less removes the item. Tenant-scoped.
const setItemQuantity = (itemId, restaurantId, quantity, callback) => {

    const qty = Number(quantity);
    if (!Number.isFinite(qty) || qty <= 0) {
        return removeOrderItem(itemId, restaurantId, callback);
    }

    db.query(
        `SELECT o.id AS orderId, oi.price
         FROM order_items oi
         INNER JOIN orders o ON oi.order_id = o.id
         WHERE oi.id = ? AND o.restaurant_id = ?`,
        [itemId, restaurantId],
        (err, rows) => {
            if (err) return callback(err);
            if (!rows.length) return callback(null, { affectedRows: 0 });
            const orderId = rows[0].orderId;
            const total = Math.round(Number(rows[0].price) * qty * 100) / 100;

            db.query(
                `UPDATE order_items oi
                 INNER JOIN orders o ON oi.order_id = o.id
                 SET oi.quantity = ?, oi.total = ?
                 WHERE oi.id = ? AND o.restaurant_id = ?`,
                [qty, total, itemId, restaurantId],
                (err) => {
                    if (err) return callback(err);

                    db.query(
                        `SELECT COALESCE(SUM(oi.total), 0) AS subtotal
                         FROM order_items oi WHERE oi.order_id = ?`,
                        [orderId],
                        (err, sumRows) => {
                            if (err) return callback(err);

                            totalsForOrder(orderId, restaurantId, sumRows[0].subtotal, (err, t) => {
                                if (err) return callback(err);

                                db.query(
                                    `UPDATE orders SET subtotal=?, discount=?, tax=?, service_charge=?, charges_total=?, grand_total=?
                                     WHERE id=? AND restaurant_id=?`,
                                    [t.subtotal, t.discount, t.tax, t.service_charge, t.charges_total, t.grand_total, orderId, restaurantId],
                                    (err) => callback(err, { orderId, quantity: qty })
                                );
                            });
                        }
                    );
                }
            );
        }
    );

};

// ---------------------------------------------------------------------------
// Bills history (cashier "Bills" screen) — settled bills that can be corrected
// and reprinted when an item was rung up twice or missed.
// ---------------------------------------------------------------------------

// Today's settled bills, newest first (tenant-scoped).
const getTodaysBills = (restaurantId, callback) => {

    const sql = `
        SELECT
            o.id,
            o.order_number,
            o.order_type,
            o.source,
            (o.online_receipt IS NOT NULL) AS has_slip,
            o.no_kitchen,
            o.item_edited,
            -- Cancelled bills are listed alongside settled ones. A cancelled
            -- number is never reused, so without showing it the sequence looks
            -- like it has lost a bill.
            o.order_status,
            o.table_id,
            o.subtotal,
            o.discount,
            o.discount_percent,
            o.tax,
            o.service_charge,
            o.grand_total,
            o.created_at,
            o.updated_at,
            dt.table_name,
            c.customer_name,
            c.mobile AS customer_mobile,
            u.full_name AS employee_name,
            st.full_name AS stylist_name,
            (SELECT COALESCE(SUM(oi.quantity), 0)
             FROM order_items oi WHERE oi.order_id = o.id) AS item_count,
            (SELECT COALESCE(SUM(p.amount), 0)
             FROM payments p
             WHERE p.order_id = o.id AND p.payment_status = 'Success') AS paid_amount,
            (SELECT p.payment_method
             FROM payments p
             WHERE p.order_id = o.id AND p.payment_status = 'Success'
             ORDER BY p.id DESC LIMIT 1) AS payment_method,
            -- How many times this bill has been corrected, straight from the
            -- audit trail rather than guessed from timestamps.
            (SELECT COUNT(*)
             FROM activity_logs al
             WHERE al.restaurant_id = o.restaurant_id
               AND al.module = 'Billing'
               AND al.action = 'Bill Corrected'
               AND al.description LIKE CONCAT('Order #', o.id, ':%')) AS correction_count
        FROM orders o
        LEFT JOIN dining_tables dt ON o.table_id = dt.id
        LEFT JOIN customers c ON o.customer_id = c.id
        LEFT JOIN users u ON o.employee_id = u.id
        LEFT JOIN users st ON o.stylist_id = st.id
        WHERE o.restaurant_id = ?
          AND o.order_status IN ('Completed','Cancelled')
          AND o.deleted_at IS NULL
          -- Bills for the current OPEN business day (from when it was opened),
          -- not the calendar date — so a shop billing past midnight keeps its
          -- bills on screen until it Closes the day. Falls back to today's date
          -- when no day is open.
          AND o.created_at >= COALESCE(
              (SELECT opened_at FROM day_closures
               WHERE restaurant_id = ? AND deleted_at IS NULL
               ORDER BY (status = 'open') DESC, opened_at DESC LIMIT 1),
              CURDATE())
        ORDER BY o.id DESC
    `;

    db.query(sql, [restaurantId, restaurantId], callback);

};

// One bill's header — everything the receipt needs (tenant-scoped).
const getBillById = (orderId, restaurantId, callback) => {

    const sql = `
        SELECT
            o.id,
            o.order_number,
            o.order_type,
            o.order_status,
            o.source,
            o.cust_name,
            o.online_receipt,
            o.subtotal,
            o.discount,
            o.discount_percent,
            o.tax,
            o.service_charge,
            o.charges_total,
            o.grand_total,
            o.created_at,
            dt.table_name,
            r.restaurant_name,
            c.customer_name,
            u.full_name AS employee_name,
            st.full_name AS stylist_name,
            (SELECT p.payment_method
             FROM payments p
             WHERE p.order_id = o.id AND p.payment_status = 'Success'
             ORDER BY p.id DESC LIMIT 1) AS payment_method
        FROM orders o
        LEFT JOIN dining_tables dt ON o.table_id = dt.id
        LEFT JOIN customers c ON o.customer_id = c.id
        LEFT JOIN restaurants r ON o.restaurant_id = r.id
        LEFT JOIN users u ON o.employee_id = u.id
        LEFT JOIN users st ON o.stylist_id = st.id
        WHERE o.id = ? AND o.restaurant_id = ?
    `;

    db.query(sql, [orderId, restaurantId], (err, rows) => {

        if (err) return callback(err);
        if (!rows.length) return callback(null, rows);

        // Charge lines by name, so a reprinted bill shows the same breakdown the
        // customer was originally handed. Without them the reprint would carry a
        // grand_total its own printed lines don't add up to.
        db.query(
            "SELECT charge_name, amount FROM order_charges WHERE order_id = ? ORDER BY id",
            [orderId],
            (err, chargeRows) => {
                if (err) return callback(err);
                rows[0].charges = chargeRows || [];
                callback(null, rows);
            }
        );

    });

};

// Add an item to ONE specific order, whatever its status.
//
// Distinct from addBillItem, which targets a *table's* most recent active order
// — that can't reach a settled bill or a counter order, which is exactly what
// the Bills screen has to correct. Inserted already-served so a corrected bill
// never sends a fresh ticket to the kitchen.
const addItemToOrder = (orderId, restaurantId, menuItemId, quantity, callback) => {

    const qty = Math.max(1, Number(quantity) || 1);

    db.query(
        `SELECT o.id FROM orders o WHERE o.id = ? AND o.restaurant_id = ?`,
        [orderId, restaurantId],
        (err, orows) => {
            if (err) return callback(err);
            if (!orows.length) return callback(new Error("Bill not found."));

            db.query(
                "SELECT price FROM menu_items WHERE id=? AND restaurant_id=?",
                [menuItemId, restaurantId],
                (err, mrows) => {
                    if (err) return callback(err);
                    if (!mrows.length) return callback(new Error("Menu item not found."));

                    const price = Number(mrows[0].price);

                    db.query(
                        `INSERT INTO order_items
                         (order_id, menu_item_id, quantity, price, total, served)
                         VALUES (?, ?, ?, ?, ?, 1)`,
                        [orderId, menuItemId, qty, price, money(price * qty)],
                        (err) => {
                            if (err) return callback(err);
                            recomputeOrderTotals(orderId, restaurantId, (rtErr, totals) => {
                                if (rtErr) return callback(rtErr);
                                // Adding an item to a bill that already took money is
                                // a correction → mark it "edited" (sticky, synced). A
                                // live running-order add has no payment, so this is a
                                // no-op there. Best-effort: never fail the add.
                                db.query(
                                    `UPDATE orders SET item_edited = 1, updated_at = NOW()
                                     WHERE id = ? AND restaurant_id = ? AND item_edited = 0
                                       AND EXISTS (SELECT 1 FROM payments p
                                                   WHERE p.order_id = orders.id
                                                     AND p.restaurant_id = orders.restaurant_id
                                                     AND p.payment_status = 'Success'
                                                     AND p.deleted_at IS NULL)`,
                                    [orderId, restaurantId],
                                    () => callback(null, totals)
                                );
                            });
                        }
                    );
                }
            );
        }
    );

};

// After an order's items are edited (updateOrder), bring any payment already on
// it back into line with the new total. Without this, editing a bill AFTER it was
// paid left the till inconsistent two ways, which then split the dashboard's
// "Sales" (paid orders) from "Collection" (money received):
//   • a bill edited DOWN kept the old, larger payment amount (over-collection),
//   • an order stayed Pending even though its payment now covered the new total.
// An order with no recorded payment (the normal case: a running table order being
// edited before it is settled) is left untouched — this only acts once money has
// been taken. Mirrors what rebillOrder does for the correct-&-reprint flow.
// Returns { reconciled, difference, payment_status } for the caller.
const reconcilePaymentAfterEdit = (orderId, restaurantId, callback) => {

    const dbp = db.promise();

    // Re-derive the bill's own total from the items that are on it NOW, before we
    // look at the payment. This is the root-cause guard for the "Sales vs
    // Collected" gap: an edit (especially the replace-all-items path, or one
    // interrupted midway) could leave orders.grand_total out of step with the
    // order_items, and the payment was then reconciled against that stale total —
    // so a bill's total, its items and the money taken could all disagree (seen
    // on TT bill #86: items ₹1320, total ₹1000, cash ₹1320). Recomputing here
    // makes the stored total always equal the items before anything reads it.
    const recompute = () => new Promise((resolve, reject) =>
        recomputeOrderTotals(orderId, restaurantId, (e, t) => (e ? reject(e) : resolve(t)))
    );

    (async () => {
        await recompute();

        const [[order]] = await dbp.query(
            `SELECT id, grand_total, payment_status, table_id
             FROM orders WHERE id=? AND restaurant_id=? AND deleted_at IS NULL`,
            [orderId, restaurantId]
        );
        if (!order) return { reconciled: false, difference: 0, payment_status: null };

        const grand = money(Number(order.grand_total));

        const [pays] = await dbp.query(
            `SELECT id, amount, payment_method FROM payments
             WHERE order_id=? AND restaurant_id=? AND payment_status='Success' AND deleted_at IS NULL
             ORDER BY id`,
            [orderId, restaurantId]
        );
        // No money taken yet → an ordinary running-order edit. Nothing to do.
        if (!pays.length) return { reconciled: false, difference: 0, payment_status: order.payment_status };

        // An item was changed on a bill that already took money → a real
        // correction. Mark it "edited" (sticky, and synced on the order row so the
        // tag shows on the till AND the cloud). This runs ONLY from the item-edit
        // endpoints; a payment-method change or a plain reprint never reaches here.
        await dbp.query(
            "UPDATE orders SET item_edited = 1, updated_at = NOW() WHERE id = ? AND restaurant_id = ? AND item_edited = 0",
            [orderId, restaurantId]
        );

        const paidBefore = money(pays.reduce((s, p) => s + Number(p.amount), 0));
        const difference = money(grand - paidBefore);

        // THE RULE: a restaurant never keeps an over- or under-collection. Once a
        // bill is settled, the recorded money is brought to the corrected total —
        // the customer is refunded the extra (edited down) or charged the
        // shortfall (edited up), so Collected always equals the bill. This now
        // covers ANY number of tender rows (the old code moved only a SINGLE
        // payment, so a split bill — or one edited twice — still drifted and split
        // the dashboard's Sales from its Collected).
        //
        //   • Settled (was fully Paid): force SUM(payments) == grand, both ways.
        //   • Not settled (Partial/Pending): never fabricate an uncollected
        //     shortfall — a genuine part-payment stays owing. Only refund a real
        //     OVER-payment back down to the new total (never keep more than the bill).
        const wasSettled = order.payment_status === "Paid";
        const overpaid = paidBefore > grand;
        if ((wasSettled || overpaid) && difference !== 0) {
            // Apply the whole delta to the most recent tender, cascading to older
            // rows only if a refund is larger than the last row; a row is never
            // driven negative.
            let remaining = difference; // +ve = collect shortfall, -ve = refund
            for (let i = pays.length - 1; i >= 0 && remaining !== 0; i--) {
                const cur = money(Number(pays[i].amount));
                let next = money(cur + remaining);
                if (next < 0) next = 0;
                const applied = money(next - cur);
                if (applied !== 0) {
                    await dbp.query(
                        "UPDATE payments SET amount=?, updated_at=NOW() WHERE id=? AND restaurant_id=?",
                        [next, pays[i].id, restaurantId]
                    );
                }
                remaining = money(remaining - applied);
            }
            // A shortfall that outran every row (shouldn't happen) goes on the
            // newest tender so the money still totals the bill.
            if (remaining > 0) {
                await dbp.query(
                    "UPDATE payments SET amount=amount+?, updated_at=NOW() WHERE id=? AND restaurant_id=?",
                    [remaining, pays[pays.length - 1].id, restaurantId]
                );
            }
        }

        const [[sumRow]] = await dbp.query(
            `SELECT IFNULL(SUM(amount),0) AS paid FROM payments
             WHERE order_id=? AND restaurant_id=? AND payment_status='Success' AND deleted_at IS NULL`,
            [orderId, restaurantId]
        );
        const paid = money(Number(sumRow.paid));

        let status = "Pending";
        if (paid > 0 && paid >= grand) status = "Paid";
        else if (paid > 0) status = "Partial";

        if (status === "Paid") {
            await dbp.query(
                "UPDATE orders SET payment_status='Paid', order_status='Completed' WHERE id=? AND restaurant_id=?",
                [orderId, restaurantId]
            );
            // A fully paid table order frees its table.
            if (order.table_id) {
                await dbp.query(
                    "UPDATE dining_tables SET status='Available', current_bill=0 WHERE id=? AND restaurant_id=?",
                    [order.table_id, restaurantId]
                );
            }
        } else {
            await dbp.query(
                "UPDATE orders SET payment_status=? WHERE id=? AND restaurant_id=?",
                [status, orderId, restaurantId]
            );
        }

        return { reconciled: true, difference, payment_status: status };
    })()
        .then((r) => callback(null, r))
        .catch((e) => callback(e));

};

// Re-settle an edited bill: recompute its totals from the items that are now on
// it, then bring the recorded payment into line so the till matches the paper.
// Returns { before, after } so the caller can write a meaningful audit entry.
const rebillOrder = (orderId, restaurantId, paymentMethod, callback) => {

    // "What the customer was charged" is the recorded payment, not the order
    // row — by the time we get here the item edits have already rewritten the
    // order's totals, so comparing against it would always report no change.
    db.query(
        `SELECT p.id, p.payment_method, p.amount, o.grand_total
         FROM orders o
         LEFT JOIN payments p
           ON p.order_id = o.id AND p.restaurant_id = o.restaurant_id
          AND p.payment_status = 'Success'
         WHERE o.id = ? AND o.restaurant_id = ?
         ORDER BY p.id DESC LIMIT 1`,
        [orderId, restaurantId],
        (err, before) => {
            if (err) return callback(err);
            if (!before.length) return callback(new Error("Bill not found."));

            const paidRow = before[0].id ? before[0] : null;
            const previousTotal = Number(
                paidRow ? paidRow.amount : before[0].grand_total
            );

            recomputeOrderTotals(orderId, restaurantId, (err, totals) => {

                if (err) return callback(err);

                const method = paymentMethod || (paidRow ? paidRow.payment_method : "Cash");

                const done = () => callback(null, {
                    orderId,
                    previousTotal,
                    newTotal: totals.grand_total,
                    difference: money(totals.grand_total - previousTotal),
                    ...totals
                });

                // No payment on record (e.g. a bill settled before this feature
                // existed) — create one rather than lose the sale.
                if (!paidRow) {
                    return recordPayment(
                        orderId, restaurantId, method, totals.grand_total,
                        "Recorded on bill correction",
                        (err) => err ? callback(err) : done()
                    );
                }

                db.query(
                    `UPDATE payments SET amount=?, payment_method=?
                     WHERE id=? AND restaurant_id=?`,
                    [totals.grand_total, method, paidRow.id, restaurantId],
                    (err) => {
                        if (err) return callback(err);

                        db.query(
                            "UPDATE orders SET payment_status='Paid' WHERE id=? AND restaurant_id=?",
                            [orderId, restaurantId],
                            (err) => err ? callback(err) : done()
                        );
                    }
                );

            });
        }
    );

};

// Count of orders created today (tenant-scoped)
const getTodaysOrderCount = (restaurantId, callback) => {

    db.query(
        `SELECT COUNT(*) AS total
         FROM orders
         WHERE restaurant_id = ? AND DATE(created_at) = CURDATE()
           AND order_status != 'Cancelled'`,
        [restaurantId],
        callback
    );

};

// Live suggestions while the cashier types a phone number: past phone-order
// customers whose number STARTS WITH what has been typed so far (>= 3 digits).
// Matched on digits only. One row per number, newest first, with its known name.
const suggestCustomersByPhone = (restaurantId, prefixDigits, callback) => {
    db.query(
        `SELECT customer_phone, MAX(cust_name) AS cust_name,
                MAX(customer_address) AS customer_address,
                MAX(customer_locality) AS customer_locality,
                MAX(created_at) AS last_at
         FROM orders
         WHERE restaurant_id = ?
           AND customer_phone IS NOT NULL AND customer_phone <> ''
           AND REPLACE(REPLACE(REPLACE(customer_phone, ' ', ''), '+', ''), '-', '') LIKE ?
         GROUP BY customer_phone
         ORDER BY last_at DESC
         LIMIT 8`,
        [restaurantId, prefixDigits + "%"],
        (err, rows) => (err ? callback(err) : callback(null, rows || []))
    );
};

// Returning phone-order customer: the most recent name saved against this phone
// number at this restaurant. Phone is matched on digits only (the stored value
// may carry spaces / + / -). Returns the row, or null when the number is new.
const findCustomerByPhone = (restaurantId, phoneDigits, callback) => {
    db.query(
        `SELECT customer_phone, cust_name, customer_address, customer_locality
         FROM orders
         WHERE restaurant_id = ?
           AND cust_name IS NOT NULL AND cust_name <> ''
           AND REPLACE(REPLACE(REPLACE(customer_phone, ' ', ''), '+', ''), '-', '') = ?
         ORDER BY created_at DESC
         LIMIT 1`,
        [restaurantId, phoneDigits],
        (err, rows) => {
            if (err) return callback(err);
            callback(null, rows && rows[0] ? rows[0] : null);
        }
    );
};

module.exports = {
    getAllOrders,
    getOrderById,
    priceCartItems,
    createOrder,
    createOrderItems,
    getOpenOrderForTable,
    addOrderTotals,
    deductProductStock,
    deleteOrder,
    getInvoiceByOrderId,
    getInvoiceItems,
    updateTableStatus,
    getRunningOrders,
    getOrderDetails,
    updateOrderTotals,
    deleteOrderItems,
    cancelOrder,
    getTodaysOrderCount,
    findCustomerByPhone,
    suggestCustomersByPhone,
    getTableActiveItems,
    settleTable,
    billTable,
    setOrderCharges,
    markServed,
    markTableServed,
    markItemServed,
    removeOrderItem,
    setItemQuantity,
    setItemStylist,
    addBillItem,
    recomputeOrderTotals,
    recordPayment,
    getTodaysBills,
    getBillById,
    addItemToOrder,
    reconcilePaymentAfterEdit,
    rebillOrder
};
