const db = require("../config/db");

// The date to treat as "today" in a query. The cloud DB runs in UTC while
// timestamps are stored as IST wall-clock, so the server's CURDATE() is a day
// behind between IST midnight and 05:30 — every "today" figure would read zero.
// Callers pass the client's local (IST) date "YYYY-MM-DD"; we splice it in as a
// literal (validated, so it's injection-safe). Falls back to CURDATE() when no
// valid date is given (e.g. an old caller, or the till which already runs in IST).
const dayLiteral = (today) =>
    (typeof today === "string" && /^\d{4}-\d{2}-\d{2}$/.test(today)) ? `'${today}'` : "CURDATE()";

// Dashboard Summary (tenant-scoped). One call returns every headline figure
// the Admin Dashboard reads — order/sales KPI plus today's payment split and
// live operational counters (tables, kitchen, pending bills, restaurant state).
const getSummary = (restaurantId, today, callback) => {

    const D = dayLiteral(today);

    // "Today" follows the BUSINESS DAY, not the calendar date: a bill counts for
    // the day that's currently open at the counter (from the moment it was
    // opened), so after-midnight sales stay on the still-open day — exactly like
    // the day-close Z-report. If NO day is open (e.g. the counter already pressed
    // Close Day for the evening) it falls back to the MOST RECENT day, so that
    // day's totals stay visible on the dashboard until the next day is opened —
    // instead of the whole "Today" panel dropping to zero right after closing.
    // Weekly/monthly stay on the calendar (that's the usual reporting period).
    //
    // Ultimate floor = start of TODAY: when there is NO day row at all (a brand-new
    // shop, or one whose bills/day rows were just cleared), the subquery is NULL and
    // "created_at >= NULL" matched nothing — so the dashboard read zero even while
    // orders were being rung up. COALESCE to today's date keeps today's sales
    // visible in that case, without disturbing the "keep last day after close"
    // fallback (the subquery is only NULL when there are genuinely no day rows).
    const openWin = `COALESCE((SELECT opened_at FROM day_closures WHERE restaurant_id = ? AND deleted_at IS NULL ORDER BY (status = 'open') DESC, opened_at DESC LIMIT 1), ${D})`;

    // "Pending Sync" (unpushed local records) is meaningful ONLY on a till: the
    // cloud is the DESTINATION and never stamps synced_at on data it receives, so
    // there it would count every order/payment ever received as "pending" — a scary
    // red number that only grows. Report the real count on the local till; 0 on the
    // cloud. (SYNC_ROLE=local on tills; unset on the cloud.)
    const pendingSyncExpr = process.env.SYNC_ROLE === "local"
        ? `(
                (SELECT COUNT(*) FROM orders WHERE restaurant_id = ? AND (synced_at IS NULL OR updated_at > synced_at)) +
                (SELECT COUNT(*) FROM order_items WHERE order_id IN (SELECT id FROM orders WHERE restaurant_id = ?) AND (synced_at IS NULL OR updated_at > synced_at)) +
                (SELECT COUNT(*) FROM payments WHERE restaurant_id = ? AND (synced_at IS NULL OR updated_at > synced_at)) +
                (SELECT COUNT(*) FROM customers WHERE restaurant_id = ? AND (synced_at IS NULL OR updated_at > synced_at))
            )`
        : `0`;

    const sql = (`
        SELECT
            (SELECT COUNT(*) FROM orders
             WHERE restaurant_id = ? AND created_at >= ${openWin}
               AND deleted_at IS NULL
               AND order_status <> 'Cancelled') AS total_orders,

            (SELECT IFNULL(SUM(grand_total),0) FROM orders
             WHERE restaurant_id = ? AND created_at >= ${openWin}
             AND deleted_at IS NULL
             AND order_status <> 'Cancelled'
             AND payment_status='Paid') AS total_sales,

            -- Week runs Sunday..Saturday (YEARWEEK mode 0 = week starts Sunday).
            (SELECT IFNULL(SUM(grand_total),0) FROM orders
             WHERE restaurant_id = ? AND YEARWEEK(created_at, 0) = YEARWEEK(CURDATE(), 0)
             AND deleted_at IS NULL
             AND payment_status='Paid') AS week_sales,

            (SELECT IFNULL(SUM(grand_total),0) FROM orders
             WHERE restaurant_id = ? AND MONTH(created_at) = MONTH(CURDATE()) AND YEAR(created_at) = YEAR(CURDATE())
             AND deleted_at IS NULL
             AND payment_status='Paid') AS month_sales,

            -- Online orders (Swiggy/Zomato/Ownly) for the open business day. They
            -- are counted in their OWN bucket — NOT cash/card/UPI (they write no
            -- payment row). deliveries = how many online orders; online_sales =
            -- their money (the platform's own printed totals).
            (SELECT COUNT(*) FROM orders
             WHERE restaurant_id = ? AND created_at >= ${openWin}
               AND deleted_at IS NULL
               AND order_status <> 'Cancelled'
               AND source IN ('Swiggy','Zomato','Ownly')) AS deliveries,

            (SELECT IFNULL(SUM(grand_total),0) FROM orders
             WHERE restaurant_id = ? AND created_at >= ${openWin}
               AND deleted_at IS NULL
               AND order_status <> 'Cancelled'
               AND payment_status='Paid'
               AND source IN ('Swiggy','Zomato','Ownly')) AS online_sales,

            -- The shop's enabled order channels (CSV). The dashboard shows the
            -- Online Sales / Deliveries tiles ONLY when this contains an online
            -- platform, so shops that don't use online never see those tiles.
            (SELECT order_channels FROM printer_settings WHERE restaurant_id = ? LIMIT 1) AS order_channels,

            -- Occupied tables are DERIVED from active orders, not dining_tables.status.
            -- A table's status is only synced cloud->till (down), so the till's live
            -- "Occupied" never reaches the cloud and the cloud dashboard always read
            -- 0/N. An active order (placed, not yet settled or cancelled) IS synced
            -- up, so counting the distinct tables with one is live on both the till
            -- and the cloud — and it's the true meaning of "occupied".
            (SELECT COUNT(DISTINCT o.table_id) FROM orders o
             WHERE o.restaurant_id = ? AND o.table_id IS NOT NULL
               AND o.deleted_at IS NULL
               AND o.order_status NOT IN ('Cancelled','Completed')
               AND o.payment_status <> 'Paid') AS occupied_tables,

            (SELECT COUNT(*) FROM dining_tables
             WHERE restaurant_id = ?) AS total_tables,

            (SELECT COUNT(*) FROM orders
             WHERE restaurant_id = ?
             AND deleted_at IS NULL
             AND order_status IN ('Pending','Preparing','Ready')) AS kitchen_orders,

            (SELECT COUNT(*) FROM orders
             WHERE restaurant_id = ?
             AND deleted_at IS NULL
             AND order_status <> 'Cancelled'
             AND payment_status IN ('Pending','Partial')) AS pending_bills,

            (SELECT IFNULL(SUM(amount),0) FROM payments
             WHERE restaurant_id = ? AND payment_status='Success'
             AND deleted_at IS NULL
             AND payment_date >= ${openWin}
             AND order_id IN (SELECT id FROM orders WHERE restaurant_id = ? AND order_status <> 'Cancelled' AND deleted_at IS NULL)) AS total_collection,

            (SELECT IFNULL(SUM(CASE WHEN payment_method='Cash' THEN amount END),0) FROM payments
             WHERE restaurant_id = ? AND payment_status='Success'
             AND deleted_at IS NULL
             AND payment_date >= ${openWin}
             AND order_id IN (SELECT id FROM orders WHERE restaurant_id = ? AND order_status <> 'Cancelled' AND deleted_at IS NULL)) AS cash_amount,

            (SELECT IFNULL(SUM(CASE WHEN payment_method='UPI' THEN amount END),0) FROM payments
             WHERE restaurant_id = ? AND payment_status='Success'
             AND deleted_at IS NULL
             AND payment_date >= ${openWin}
             AND order_id IN (SELECT id FROM orders WHERE restaurant_id = ? AND order_status <> 'Cancelled' AND deleted_at IS NULL)) AS upi_amount,

            (SELECT IFNULL(SUM(CASE WHEN payment_method='Card' THEN amount END),0) FROM payments
             WHERE restaurant_id = ? AND payment_status='Success'
             AND deleted_at IS NULL
             AND payment_date >= ${openWin}
             AND order_id IN (SELECT id FROM orders WHERE restaurant_id = ? AND order_status <> 'Cancelled' AND deleted_at IS NULL)) AS card_amount,

            (SELECT IFNULL(SUM(CASE WHEN payment_method='Wallet' THEN amount END),0) FROM payments
             WHERE restaurant_id = ? AND payment_status='Success'
             AND deleted_at IS NULL
             AND payment_date >= ${openWin}
             AND order_id IN (SELECT id FROM orders WHERE restaurant_id = ? AND order_status <> 'Cancelled' AND deleted_at IS NULL)) AS wallet_amount,

            (SELECT IFNULL(SUM(CASE WHEN payment_method IN ('Bank Transfer','Split') THEN amount END),0) FROM payments
             WHERE restaurant_id = ? AND payment_status='Success'
             AND deleted_at IS NULL
             AND payment_date >= ${openWin}
             AND order_id IN (SELECT id FROM orders WHERE restaurant_id = ? AND order_status <> 'Cancelled' AND deleted_at IS NULL)) AS other_amount,

            -- Bharath Pay + GPay as their OWN buckets (Anandhi uses these instead of
            -- the generic UPI). 0 for shops that don't use them, so the donut only
            -- shows a slice where there's money. Each '?' here is the same restaurant
            -- id (params are derived by counting '?'), so adding these is binding-safe.
            (SELECT IFNULL(SUM(CASE WHEN payment_method='Bharath Pay' THEN amount END),0) FROM payments
             WHERE restaurant_id = ? AND payment_status='Success'
             AND deleted_at IS NULL
             AND payment_date >= ${openWin}
             AND order_id IN (SELECT id FROM orders WHERE restaurant_id = ? AND order_status <> 'Cancelled' AND deleted_at IS NULL)) AS bharath_amount,

            (SELECT IFNULL(SUM(CASE WHEN payment_method='GPay' THEN amount END),0) FROM payments
             WHERE restaurant_id = ? AND payment_status='Success'
             AND deleted_at IS NULL
             AND payment_date >= ${openWin}
             AND order_id IN (SELECT id FROM orders WHERE restaurant_id = ? AND order_status <> 'Cancelled' AND deleted_at IS NULL)) AS gpay_amount,

            -- Salon dashboard: distinct customers billed today, and stock
            -- items at or below their reorder level.
            (SELECT COUNT(DISTINCT customer_id) FROM orders
             WHERE restaurant_id = ? AND created_at >= ${openWin}
               AND deleted_at IS NULL
               AND customer_id IS NOT NULL
               AND order_status <> 'Cancelled') AS customers_today,

            (SELECT COUNT(*) FROM inventory_items
             WHERE restaurant_id = ? AND deleted_at IS NULL
               AND status = 'Active' AND quantity <= min_quantity) AS low_stock_items,

            ${pendingSyncExpr} AS pending_sync,

            (SELECT restaurant_name FROM restaurants WHERE id=?) AS restaurant_name,

            -- True business day status (opened at the counter)
            (SELECT COUNT(*) > 0 FROM day_closures WHERE restaurant_id = ? AND status = 'open' AND deleted_at IS NULL) AS day_is_open,

            -- The business day the "today" figures above actually belong to: the
            -- open day, or the most recent day when none is open (so the label can
            -- say which day's totals are on screen until the next day is opened).
            (SELECT DATE_FORMAT(business_date, '%Y-%m-%d') FROM day_closures WHERE restaurant_id = ? AND deleted_at IS NULL ORDER BY (status = 'open') DESC, opened_at DESC LIMIT 1) AS today_business_date,

            COALESCE(
                (SELECT restaurant_status FROM settings WHERE restaurant_id=?),
                (SELECT status FROM restaurants WHERE id=?)
            ) AS restaurant_status,
            COALESCE(
                (SELECT opening_time FROM settings WHERE restaurant_id=?),
                (SELECT opening_time FROM restaurants WHERE id=?)
            ) AS opening_time,
            COALESCE(
                (SELECT closing_time FROM settings WHERE restaurant_id=?),
                (SELECT closing_time FROM restaurants WHERE id=?)
            ) AS closing_time
    `).replace(/CURDATE\(\)/g, D);

    // Every placeholder in this query is the same restaurant id, and the list
    // was a hand-counted row of 16. Deriving the count from the SQL means adding
    // or removing a subquery can't silently shift the bindings by one.
    const params = new Array((sql.match(/\?/g) || []).length).fill(restaurantId);

    db.query(sql, params, callback);

};

// Today's Sales (tenant-scoped)
const getTodaysSales = (restaurantId, today, callback) => {

    // Business day: the orders since the counter opened the current day. Floors to
    // the start of today when there is no day row at all, so a fresh/just-cleared
    // shop still lists the sales it's ringing up (see getSummary for the why).
    const D = dayLiteral(today);
    const openWin = `COALESCE((SELECT opened_at FROM day_closures WHERE restaurant_id = ? AND deleted_at IS NULL ORDER BY (status = 'open') DESC, opened_at DESC LIMIT 1), ${D})`;
    db.query(`
        SELECT
            order_number,
            grand_total,
            payment_status,
            created_at
        FROM orders
        WHERE restaurant_id = ? AND created_at >= ${openWin}
          AND deleted_at IS NULL
        ORDER BY created_at DESC
    `, [restaurantId, restaurantId], callback);

};

// Recent Orders (tenant-scoped). Rich enough for the dashboard's Recent Orders
// table: type, item count and the latest successful payment method.
const getRecentOrders = (restaurantId, callback) => {

    db.query(`
        SELECT
            o.id,
            o.order_number,
            o.order_type,
            o.order_status,
            o.payment_status,
            o.grand_total,
            o.created_at,
            (SELECT COALESCE(SUM(oi.quantity), 0)
             FROM order_items oi WHERE oi.order_id = o.id) AS total_items,
            (SELECT p.payment_method
             FROM payments p
             WHERE p.order_id = o.id AND p.payment_status = 'Success'
             ORDER BY p.id DESC LIMIT 1) AS payment_method
        FROM orders o
        WHERE o.restaurant_id = ?
          AND o.deleted_at IS NULL
        ORDER BY o.created_at DESC
        LIMIT 10
    `, [restaurantId], callback);

};

// Top Selling Items (tenant-scoped via parent order) with revenue.
const getTopItems = (restaurantId, callback) => {

    const sql = `
        SELECT
            mi.item_name,
            SUM(oi.quantity) AS total_qty,
            SUM(oi.total) AS total_sales
        FROM order_items oi
        INNER JOIN menu_items mi ON oi.menu_item_id = mi.id
        INNER JOIN orders o ON oi.order_id = o.id
        WHERE o.restaurant_id = ?
          AND o.deleted_at IS NULL
          AND o.order_status <> 'Cancelled'
        GROUP BY oi.menu_item_id
        ORDER BY total_qty DESC
        LIMIT 10
    `;

    db.query(sql, [restaurantId], callback);

};

// Table Status (tenant-scoped)
const getTableStatus = (restaurantId, callback) => {

    db.query(`
        SELECT
            table_name,
            status
        FROM dining_tables
        WHERE restaurant_id = ?
        ORDER BY table_name
    `, [restaurantId], callback);

};

// Sales Chart (tenant-scoped). Days are BUSINESS days: each paid bill is bucketed
// by the day it was opened under (day_closures window), so after-midnight sales
// stay on the still-open day's bar. "today" is the current open day, "yesterday"
// the last closed day.
const getSalesChart = (period, restaurantId, today, callback) => {

    const D = dayLiteral(today);
    // The business day a bill belongs to (the day_closures window containing it).
    const bizDay = "(SELECT DATE_FORMAT(dc.business_date, '%Y-%m-%d') FROM day_closures dc " +
        "WHERE dc.restaurant_id = o.restaurant_id AND dc.deleted_at IS NULL " +
        "AND o.created_at >= COALESCE(dc.opened_at, dc.business_date) " +
        "AND (dc.closed_at IS NULL OR o.created_at < dc.closed_at) " +
        "ORDER BY dc.opened_at DESC LIMIT 1)";
    const openWin = `COALESCE((SELECT opened_at FROM day_closures WHERE restaurant_id = ? AND deleted_at IS NULL ORDER BY (status = 'open') DESC, opened_at DESC LIMIT 1), ${D})`;
    let sql = "";

    if (period === "today") {

        sql = `
            SELECT HOUR(o.created_at) AS label, SUM(o.grand_total) AS sales
            FROM orders o
            WHERE o.restaurant_id = ? AND o.deleted_at IS NULL AND o.payment_status='Paid'
              AND o.created_at >= ${openWin}
            GROUP BY HOUR(o.created_at)
            ORDER BY HOUR(o.created_at)
        `;

    } else if (period === "yesterday") {

        const lastOpen  = "(SELECT opened_at FROM day_closures WHERE restaurant_id = ? AND status='closed' AND deleted_at IS NULL ORDER BY closed_at DESC LIMIT 1)";
        const lastClose = "(SELECT closed_at FROM day_closures WHERE restaurant_id = ? AND status='closed' AND deleted_at IS NULL ORDER BY closed_at DESC LIMIT 1)";
        sql = `
            SELECT HOUR(o.created_at) AS label, SUM(o.grand_total) AS sales
            FROM orders o
            WHERE o.restaurant_id = ? AND o.deleted_at IS NULL AND o.payment_status='Paid'
              AND o.created_at >= ${lastOpen} AND o.created_at < ${lastClose}
            GROUP BY HOUR(o.created_at)
            ORDER BY HOUR(o.created_at)
        `;

    } else if (period === "week") {

        sql = `
            SELECT bd AS label, SUM(grand_total) AS sales FROM (
                SELECT ${bizDay} AS bd, o.grand_total
                FROM orders o
                WHERE o.restaurant_id = ? AND o.deleted_at IS NULL AND o.payment_status='Paid'
            ) t
            WHERE t.bd IS NOT NULL AND YEARWEEK(t.bd, 0) = YEARWEEK(${D}, 0)
            GROUP BY t.bd
            ORDER BY t.bd
        `;

    } else {

        sql = `
            SELECT bd AS label, SUM(grand_total) AS sales FROM (
                SELECT ${bizDay} AS bd, o.grand_total
                FROM orders o
                WHERE o.restaurant_id = ? AND o.deleted_at IS NULL AND o.payment_status='Paid'
            ) t
            WHERE t.bd IS NOT NULL AND MONTH(t.bd) = MONTH(${D}) AND YEAR(t.bd) = YEAR(${D})
            GROUP BY t.bd
            ORDER BY t.bd
        `;

    }

    const params = new Array((sql.match(/\?/g) || []).length).fill(restaurantId);
    db.query(sql, params, callback);

};

// Salon: each stylist's day so far (tenant-scoped). Customers, bills and sales
// count paid bills only; unpaid_bills shows what's still open at the desk. Every
// active stylist is listed, including those with nothing yet, so the owner sees
// who is idle; an inactive one appears only if they billed today.
const getStylistBoard = (restaurantId, today, callback) => {

    // "Today" = the current open business day (opened at the counter). Floors to
    // start-of-today when there is no day row, so a fresh shop still shows activity.
    const D = dayLiteral(today);
    const openWin = `COALESCE((SELECT opened_at FROM day_closures WHERE restaurant_id = ? AND deleted_at IS NULL ORDER BY (status = 'open') DESC, opened_at DESC LIMIT 1), ${D})`;
    // Credit each service LINE to the stylist chosen on it (order_items.stylist_id),
    // falling back to the bill's stylist (orders.stylist_id) for lines/old bills
    // with none. So a bill worked by two stylists splits between them.
    //
    // "sales" is each stylist's share of what the bill ACTUALLY collected, not the
    // menu price of their services: a line is scaled by the bill's collected ratio
    // (grand_total / subtotal) so a discount (or charge/tax) is spread across its
    // services. Without this, a 20%-off bill credited the stylists the full
    // pre-discount price, so the board's sales added up to MORE than the money that
    // came in and never matched the dashboard/report total. "services" is the
    // quantity they did; bills/customers count the distinct bills they had a line on.
    const sql = `
        SELECT
            u.id,
            u.full_name,
            COUNT(DISTINCT CASE WHEN li.order_status = 'Completed' THEN li.customer_id END) AS customers,
            COUNT(DISTINCT CASE WHEN li.order_status = 'Completed' THEN li.order_id END) AS bills,
            COUNT(DISTINCT CASE WHEN li.order_status = 'Pending' THEN li.order_id END) AS unpaid_bills,
            COALESCE(SUM(CASE WHEN li.order_status = 'Completed' THEN li.line_total END), 0) AS sales,
            COALESCE(SUM(CASE WHEN li.order_status = 'Completed' THEN li.qty END), 0) AS services,
            MAX(CASE WHEN li.order_status = 'Completed' THEN li.created_at END) AS last_bill_at
        FROM users u
        LEFT JOIN (
            SELECT COALESCE(oi.stylist_id, o.stylist_id) AS eff_stylist,
                   o.id AS order_id, o.customer_id, o.order_status, o.created_at,
                   oi.total * (CASE WHEN o.subtotal > 0 THEN o.grand_total / o.subtotal ELSE 1 END) AS line_total,
                   oi.quantity AS qty
            FROM orders o
            INNER JOIN order_items oi ON oi.order_id = o.id
            WHERE o.restaurant_id = ?
              AND o.order_status IN ('Completed', 'Pending')
              AND o.deleted_at IS NULL
              AND o.created_at >= ${openWin}
        ) li ON li.eff_stylist = u.id
        WHERE u.restaurant_id = ?
          AND u.role = 'stylist'
          AND u.deleted_at IS NULL
        GROUP BY u.id, u.full_name, u.status
        HAVING u.status = 'Active' OR bills > 0
        ORDER BY sales DESC, customers DESC, u.full_name ASC
    `;

    const params = new Array((sql.match(/\?/g) || []).length).fill(restaurantId);
    db.query(sql, params, callback);

};

// Restaurant: each order-taker's day so far (tenant-scoped) — waiters AND
// cashiers, so a counter-only shop (no waiters) still sees who billed. Orders,
// items, bills and sales count every order created today that isn't cancelled;
// bills and sales additionally require the order to be paid (the same rule the
// summary cards use). Every active staff member is listed, including those with
// no orders yet, so the owner sees who is idle; an inactive one appears only if
// they took an order today. Items are counted through the order's order_items
// rows, so "items" is the quantity of menu items handled, not the bill count.
const getWaiterBoard = (restaurantId, today, callback) => {

    // "Today" = the current open business day (opened at the counter). Floors to
    // start-of-today when there is no day row at all, so a fresh/just-cleared shop
    // still shows live staff activity instead of every row reading zero (same fix
    // and reasoning as getSummary's today window).
    const D = dayLiteral(today);
    const openWin = `COALESCE((SELECT opened_at FROM day_closures WHERE restaurant_id = ? AND deleted_at IS NULL ORDER BY (status = 'open') DESC, opened_at DESC LIMIT 1), ${D})`;
    const sql = `
        SELECT
            u.id,
            u.full_name,
            u.role,
            COALESCE(SUM(o.order_status <> 'Cancelled'), 0) AS orders,
            COALESCE(SUM(it.items_qty), 0) AS items,
            COALESCE(SUM(o.order_status <> 'Cancelled' AND o.payment_status = 'Paid'), 0) AS bills,
            COALESCE(SUM(CASE
                WHEN o.order_status <> 'Cancelled' AND o.payment_status = 'Paid'
                THEN o.grand_total END), 0) AS sales,
            MAX(CASE WHEN o.order_status <> 'Cancelled' THEN o.created_at END) AS last_order_at
        FROM users u
        LEFT JOIN orders o
               ON o.employee_id = u.id
              AND o.restaurant_id = u.restaurant_id
              AND o.order_status <> 'Cancelled'
              AND o.deleted_at IS NULL
              AND o.created_at >= ${openWin}
        LEFT JOIN (
                -- Item quantity per order, only for the open day's live orders.
                SELECT o2.id AS order_id,
                       COALESCE(SUM(oi.quantity), 0) AS items_qty
                FROM orders o2
                INNER JOIN order_items oi ON oi.order_id = o2.id
                WHERE o2.restaurant_id = ?
                  AND o2.deleted_at IS NULL
                  AND o2.order_status <> 'Cancelled'
                  AND o2.created_at >= ${openWin}
                GROUP BY o2.id
            ) it ON it.order_id = o.id
        WHERE u.restaurant_id = ?
          AND u.role IN ('waiter', 'cashier')
          AND u.deleted_at IS NULL
        GROUP BY u.id, u.full_name, u.role, u.status
        HAVING u.status = 'Active' OR orders > 0
        ORDER BY orders DESC, sales DESC, u.full_name ASC
    `;

    const params = new Array((sql.match(/\?/g) || []).length).fill(restaurantId);
    db.query(sql, params, callback);

};

// Online / delivery orders for the open business day, broken down PER CHANNEL
// (Phone + Swiggy + Zomato + Ownly). Feeds the owner Dashboard's "delivery
// section": one row per channel with its order count and money. Same business-
// day window + Cancelled exclusion as getSummary's online tiles, so the section
// totals reconcile with the "Deliveries" / "Online Sales" headline cards.
// Money is paid-only (grand_total of Paid orders), matching online_sales.
const getOnlineBreakdown = (restaurantId, today, callback) => {

    const D = dayLiteral(today);

    const openWin = `COALESCE((SELECT opened_at FROM day_closures WHERE restaurant_id = ? AND deleted_at IS NULL ORDER BY (status = 'open') DESC, opened_at DESC LIMIT 1), ${D})`;

    db.query(`
        SELECT
            source,
            COUNT(*) AS orders,
            IFNULL(SUM(CASE WHEN payment_status = 'Paid' THEN grand_total ELSE 0 END), 0) AS sales
        FROM orders
        WHERE restaurant_id = ?
          AND created_at >= ${openWin}
          AND deleted_at IS NULL
          AND order_status <> 'Cancelled'
          AND source IN ('Phone', 'Swiggy', 'Zomato', 'Ownly')
        GROUP BY source
    `, [restaurantId, restaurantId], callback);

};

// Trivial heartbeat used by the Connection Status widget — verifies the
// database connection is alive (tenant-agnostic).
const ping = (callback) => {
    db.query("SELECT 1 AS ok", callback);
};

module.exports = {
    getSummary,
    getTodaysSales,
    getRecentOrders,
    getTopItems,
    getTableStatus,
    getSalesChart,
    getStylistBoard,
    getWaiterBoard,
    getOnlineBreakdown,
    ping
};
