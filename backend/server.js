require("dotenv").config();

const path = require("path");
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const kitchenRoutes = require("./routes/kitchenRoutes");


const app = express();
// Behind nginx: trust the first proxy so req.ip is the real client, not nginx.
app.set("trust proxy", 1);
app.use(helmet());
const restaurantRoutes = require("./routes/restaurantRoutes");
const employeeRoutes = require("./routes/employeeRoutes");
const categoryRoutes = require("./routes/categoryRoutes");
const tableRoutes = require("./routes/tableRoutes");
const customerRoutes = require("./routes/customerRoutes");
const orderRoutes = require("./routes/orderRoutes");
const paymentRoutes = require("./routes/paymentRoutes");
const dashboardRoutes = require("./routes/dashboardRoutes");
const reportRoutes = require("./routes/reportRoutes");
const authRoutes = require("./routes/authRoutes");
const errorHandler = require("./middleware/errorHandler");
const authMiddleware = require("./middleware/authMiddleware");
const roleMiddleware = require("./middleware/roleMiddleware");
/*
|--------------------------------------------------------------------------
| Database Connection
|--------------------------------------------------------------------------
*/

const db = require("./config/db");
const { runSyncSchema } = require("./migrations/syncColumns");

// Add the sync columns (uuid / deleted_at / synced_at / updated_at) after the
// inline table migrations below have had a moment to create their tables.
// Idempotent and self-skipping, so the exact delay is not critical.
setTimeout(() => {
    runSyncSchema()
        .then(() => {
            // Migrations may have just added columns (e.g. restaurants
            // .business_type) AFTER the sync worker cached each table's column
            // set. Drop that cache so the next pull applies the new columns
            // instead of silently dropping them.
            try { require("./sync/syncEngine").invalidateColumnCache(); } catch (e) { /* sync not loaded */ }
        })
        .catch((err) =>
            console.error("Sync schema migration error:", err.message)
        );
}, 4000);

db.query(`
    CREATE TABLE IF NOT EXISTS charges (
        id               INT AUTO_INCREMENT PRIMARY KEY,
        restaurant_id    INT NOT NULL,
        charge_name      VARCHAR(100) NOT NULL,
        description      TEXT DEFAULT NULL,
        charge_type      VARCHAR(20) NOT NULL DEFAULT 'Fixed',
        -- 'Tax' | 'Service' | 'Charge' — see migrations/010_charge_roles.sql.
        -- GST and the service charge are rows in this table, not settings.
        charge_role      VARCHAR(10) NOT NULL DEFAULT 'Charge',
        amount           DECIMAL(10,2) NOT NULL DEFAULT 0,
        -- 1 = on every bill of a matching order type; 0 = the cashier taps it.
        auto_apply       TINYINT(1) NOT NULL DEFAULT 0,
        applies_dinein   TINYINT(1) DEFAULT 1,
        applies_takeaway TINYINT(1) DEFAULT 0,
        applies_delivery TINYINT(1) DEFAULT 0,
        apply_tax        TINYINT(1) DEFAULT 1,
        status           VARCHAR(10) DEFAULT 'Active',
        created_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
`, (err) => {
    if (err) console.error("Charges table migration error:", err.message);
    else console.log("Charges table ready.");
});

db.query(`
    CREATE TABLE IF NOT EXISTS restaurant_networks (
        restaurant_id INT PRIMARY KEY,
        wan_ip        VARCHAR(64) DEFAULT NULL,
        updated_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
`, (err) => {
    if (err) console.error("restaurant_networks table migration error:", err.message);
    else console.log("restaurant_networks table ready.");
});

// Cloud side: when a restaurant last pushed (drives the admin "last synced" badge).
db.query(`
    CREATE TABLE IF NOT EXISTS sync_status (
        restaurant_uuid CHAR(36) PRIMARY KEY,
        last_sync_at    TIMESTAMP NULL DEFAULT NULL
    )
`, (err) => {
    if (err) console.error("sync_status table migration error:", err.message);
});

// Local side: per-table high-water mark for pulling down-tables from the cloud.
db.query(`
    CREATE TABLE IF NOT EXISTS sync_state (
        table_name     VARCHAR(64) PRIMARY KEY,
        last_pulled_at TIMESTAMP NULL DEFAULT NULL
    )
`, (err) => {
    if (err) console.error("sync_state table migration error:", err.message);
});

// Local side: this machine's activation state (restaurant identity + sync key
// obtained from the cloud on first run). Single row (id = 1).
db.query(`
    CREATE TABLE IF NOT EXISTS activation (
        id              TINYINT PRIMARY KEY,
        machine_id      VARCHAR(128) DEFAULT NULL,
        restaurant_uuid CHAR(36) DEFAULT NULL,
        sync_key        VARCHAR(80) DEFAULT NULL,
        activated_at    TIMESTAMP NULL DEFAULT NULL
    )
`, (err) => {
    if (err) console.error("activation table migration error:", err.message);
});

// Cloud side: per-restaurant activation key + machine sync credential.
db.query(`
    CREATE TABLE IF NOT EXISTS restaurant_activations (
        restaurant_id  INT PRIMARY KEY,
        activation_key VARCHAR(32) UNIQUE NOT NULL,
        sync_key       VARCHAR(80) NOT NULL,
        machine_id     VARCHAR(128) DEFAULT NULL,
        activated_at   TIMESTAMP NULL DEFAULT NULL,
        created_at     TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
`, (err) => {
    if (err) console.error("restaurant_activations table migration error:", err.message);
});

// Salon stock and its movement log. See migrations/013_business_type_inventory.sql.
// Created with the sync columns already in place; syncColumns.js keeps them so.
db.query(`
    CREATE TABLE IF NOT EXISTS inventory_items (
        id            INT AUTO_INCREMENT PRIMARY KEY,
        uuid          CHAR(36) NOT NULL DEFAULT (UUID()),
        restaurant_id INT NOT NULL,
        item_name     VARCHAR(150) NOT NULL,
        sku           VARCHAR(60) DEFAULT NULL,
        category      VARCHAR(100) DEFAULT NULL,
        unit          VARCHAR(20) NOT NULL DEFAULT 'pcs',
        quantity      DECIMAL(12,2) NOT NULL DEFAULT 0,
        min_quantity  DECIMAL(12,2) NOT NULL DEFAULT 0,
        cost_price    DECIMAL(10,2) NOT NULL DEFAULT 0,
        status        VARCHAR(10) NOT NULL DEFAULT 'Active',
        created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        deleted_at    TIMESTAMP NULL DEFAULT NULL,
        UNIQUE KEY uq_inventory_items_uuid (uuid),
        KEY idx_inventory_items_restaurant (restaurant_id),
        CONSTRAINT fk_inventory_items_restaurant
            FOREIGN KEY (restaurant_id) REFERENCES restaurants(id) ON DELETE CASCADE
    )
`, (err) => {
    if (err) {
        console.error("inventory_items table migration error:", err.message);
        return;
    }
    // The movement log points at an item, so it can only be created after it.
    db.query(`
        CREATE TABLE IF NOT EXISTS inventory_movements (
            id                INT AUTO_INCREMENT PRIMARY KEY,
            uuid              CHAR(36) NOT NULL DEFAULT (UUID()),
            restaurant_id     INT NOT NULL,
            inventory_item_id INT NOT NULL,
            movement_type     VARCHAR(10) NOT NULL,
            quantity          DECIMAL(12,2) NOT NULL,
            balance_after     DECIMAL(12,2) NOT NULL,
            note              VARCHAR(255) DEFAULT NULL,
            created_by        INT DEFAULT NULL,
            created_at        TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at        TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            deleted_at        TIMESTAMP NULL DEFAULT NULL,
            UNIQUE KEY uq_inventory_movements_uuid (uuid),
            KEY idx_inventory_movements_item (inventory_item_id),
            KEY idx_inventory_movements_restaurant (restaurant_id),
            CONSTRAINT fk_inventory_movements_restaurant
                FOREIGN KEY (restaurant_id) REFERENCES restaurants(id) ON DELETE CASCADE,
            CONSTRAINT fk_inventory_movements_item
                FOREIGN KEY (inventory_item_id) REFERENCES inventory_items(id) ON DELETE CASCADE
        )
    `, (moveErr) => {
        if (moveErr) console.error("inventory_movements table migration error:", moveErr.message);
        else console.log("Inventory tables ready.");
    });
});

// 020: end-of-day close / cash-up (Z-report). One snapshot row per business day
// recording the day's totals and Cash/Card/UPI collection at close time. Created
// at the till (cashier or owner) and synced UP to the cloud for reports.
db.query(`
    CREATE TABLE IF NOT EXISTS day_closures (
        id             INT AUTO_INCREMENT PRIMARY KEY,
        uuid           CHAR(36) NOT NULL DEFAULT (UUID()),
        restaurant_id  INT NOT NULL,
        business_date  DATE NOT NULL,
        bill_count     INT NOT NULL DEFAULT 0,
        gross_sales    DECIMAL(12,2) NOT NULL DEFAULT 0,
        discount_total DECIMAL(12,2) NOT NULL DEFAULT 0,
        tax_total      DECIMAL(12,2) NOT NULL DEFAULT 0,
        net_sales      DECIMAL(12,2) NOT NULL DEFAULT 0,
        cash_total     DECIMAL(12,2) NOT NULL DEFAULT 0,
        card_total     DECIMAL(12,2) NOT NULL DEFAULT 0,
        upi_total      DECIMAL(12,2) NOT NULL DEFAULT 0,
        other_total    DECIMAL(12,2) NOT NULL DEFAULT 0,
        counted_cash   DECIMAL(12,2) NULL,
        cash_variance  DECIMAL(12,2) NULL,
        notes          VARCHAR(500) DEFAULT NULL,
        status         VARCHAR(10) NOT NULL DEFAULT 'open',
        opened_by      INT DEFAULT NULL,
        opened_at      TIMESTAMP NULL DEFAULT NULL,
        closed_by      INT DEFAULT NULL,
        closed_at      TIMESTAMP NULL DEFAULT NULL,
        created_at     TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at     TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        deleted_at     TIMESTAMP NULL DEFAULT NULL,
        synced_at      TIMESTAMP NULL DEFAULT NULL,
        UNIQUE KEY uq_day_closures_uuid (uuid),
        KEY idx_day_closures_restaurant (restaurant_id),
        KEY idx_day_closures_date (restaurant_id, business_date),
        CONSTRAINT fk_day_closures_restaurant
            FOREIGN KEY (restaurant_id) REFERENCES restaurants(id) ON DELETE CASCADE
    )
`, (err) => {
    if (err) console.error("day_closures table migration error:", err.message);
    else console.log("Day closures table ready.");
});

// Owner alerts feed (day open/close, closing summary, low stock). Raised at the
// till and synced UP to the cloud, where the owner's phone app reads them over
// any network. See models/notificationModel.js and sync/syncTables.js.
db.query(`
    CREATE TABLE IF NOT EXISTS notifications (
        id             INT AUTO_INCREMENT PRIMARY KEY,
        uuid           CHAR(36) NOT NULL DEFAULT (UUID()),
        restaurant_id  INT NOT NULL,
        type           VARCHAR(40) NOT NULL,
        title          VARCHAR(160) NOT NULL,
        body           TEXT DEFAULT NULL,
        meta           TEXT DEFAULT NULL,
        dedup_key      VARCHAR(120) DEFAULT NULL,
        created_at     TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at     TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        deleted_at     TIMESTAMP NULL DEFAULT NULL,
        synced_at      TIMESTAMP NULL DEFAULT NULL,
        UNIQUE KEY uq_notifications_uuid (uuid),
        KEY idx_notifications_restaurant (restaurant_id, id),
        KEY idx_notifications_dedup (restaurant_id, dedup_key),
        CONSTRAINT fk_notifications_restaurant
            FOREIGN KEY (restaurant_id) REFERENCES restaurants(id) ON DELETE CASCADE
    )
`, (err) => {
    if (err) console.error("notifications table migration error:", err.message);
    else console.log("Notifications table ready.");
});

db.query(`
    CREATE TABLE IF NOT EXISTS bill_formats (
        id                   INT AUTO_INCREMENT PRIMARY KEY,
        restaurant_id        INT NOT NULL UNIQUE,
        paper_size           VARCHAR(20) DEFAULT 'thermal',
        show_logo            TINYINT(1) DEFAULT 0,
        show_restaurant_name TINYINT(1) DEFAULT 1,
        show_address         TINYINT(1) DEFAULT 1,
        show_phone           TINYINT(1) DEFAULT 1,
        show_email           TINYINT(1) DEFAULT 0,
        show_gst             TINYINT(1) DEFAULT 1,
        show_fssai           TINYINT(1) DEFAULT 0,
        show_order_number    TINYINT(1) DEFAULT 1,
        show_date            TINYINT(1) DEFAULT 1,
        show_time            TINYINT(1) DEFAULT 1,
        show_table_name      TINYINT(1) DEFAULT 1,
        show_customer_name   TINYINT(1) DEFAULT 0,
        show_waiter_name     TINYINT(1) DEFAULT 0,
        show_cashier_name    TINYINT(1) DEFAULT 0,
        show_payment_method  TINYINT(1) DEFAULT 1,
        show_item_qty        TINYINT(1) DEFAULT 1,
        show_item_price      TINYINT(1) DEFAULT 1,
        show_subtotal        TINYINT(1) DEFAULT 1,
        show_tax             TINYINT(1) DEFAULT 1,
        show_service_charge  TINYINT(1) DEFAULT 1,
        show_charges         TINYINT(1) DEFAULT 1,
        show_grand_total     TINYINT(1) DEFAULT 1,
        header_title         VARCHAR(100) DEFAULT NULL,
        footer_text          VARCHAR(255) DEFAULT 'Thank you! Visit again.',
        terms_text           TEXT DEFAULT NULL,
        created_at           TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at           TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        CONSTRAINT fk_bill_format_restaurant
            FOREIGN KEY (restaurant_id)
            REFERENCES restaurants(id)
            ON DELETE CASCADE
    )
`, (err) => {
    if (err) console.error("Bill formats table migration error:", err.message);
    else console.log("Bill formats table ready.");
});

db.query(`
    CREATE TABLE IF NOT EXISTS kitchen_formats (
        id                   INT AUTO_INCREMENT PRIMARY KEY,
        restaurant_id        INT NOT NULL UNIQUE,
        paper_size           VARCHAR(20) DEFAULT 'thermal',
        show_logo            TINYINT(1) DEFAULT 0,
        show_restaurant_name TINYINT(1) DEFAULT 1,
        show_address         TINYINT(1) DEFAULT 0,
        show_phone           TINYINT(1) DEFAULT 0,
        show_order_number    TINYINT(1) DEFAULT 1,
        show_date            TINYINT(1) DEFAULT 1,
        show_time            TINYINT(1) DEFAULT 1,
        show_order_type      TINYINT(1) DEFAULT 1,
        show_table_name      TINYINT(1) DEFAULT 1,
        show_customer_name   TINYINT(1) DEFAULT 0,
        show_waiter_name     TINYINT(1) DEFAULT 1,
        show_cashier_name    TINYINT(1) DEFAULT 0,
        show_item_qty        TINYINT(1) DEFAULT 1,
        show_item_name       TINYINT(1) DEFAULT 1,
        show_item_notes      TINYINT(1) DEFAULT 1,
        show_item_category   TINYINT(1) DEFAULT 0,
        header_title         VARCHAR(100) DEFAULT 'KITCHEN ORDER TICKET',
        footer_text          VARCHAR(255) DEFAULT 'Please prepare carefully.',
        created_at           TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at           TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        CONSTRAINT fk_kitchen_format_restaurant
            FOREIGN KEY (restaurant_id)
            REFERENCES restaurants(id)
            ON DELETE CASCADE
    )
`, (err) => {
    if (err) console.error("Kitchen formats table migration error:", err.message);
    else console.log("Kitchen formats table ready.");
});

// Which printer setup this restaurant runs (Admin → Settings). See
// backend/models/printerSettingModel.js for what each mode means.
db.query(`
    CREATE TABLE IF NOT EXISTS printer_settings (
        id              INT AUTO_INCREMENT PRIMARY KEY,
        restaurant_id   INT NOT NULL UNIQUE,
        printer_mode    VARCHAR(30) DEFAULT 'dual_printer',
        cashier_printer VARCHAR(150) DEFAULT NULL,
        kitchen_printer VARCHAR(150) DEFAULT NULL,
        waiter_can_print_bill TINYINT(1) NOT NULL DEFAULT 0,
        created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        CONSTRAINT fk_printer_setting_restaurant
            FOREIGN KEY (restaurant_id)
            REFERENCES restaurants(id)
            ON DELETE CASCADE
    )
`, (err) => {
    if (err) console.error("Printer settings table migration error:", err.message);
    else console.log("Printer settings table ready.");
});

// settings.restaurant_id must be UNIQUE or saveRestaurantSettings' upsert can
// never take its UPDATE branch — every save inserts another row and reads come
// back stale, so an admin's change to (say) the GST rate silently does nothing.
// See migrations/009_settings_unique_restaurant.sql.
db.query(`
    SELECT INDEX_NAME
    FROM INFORMATION_SCHEMA.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'settings'
      AND COLUMN_NAME = 'restaurant_id'
      AND NON_UNIQUE = 0
`, (err, rows) => {
    if (err) {
        console.error("Settings unique-key check error:", err.message);
        return;
    }
    if (rows && rows.length) {
        console.log("Settings restaurant_id unique key ready.");
        return;
    }
    // Keep the most recently written row per restaurant — what the admin last
    // intended — then constrain the table so this can't recur.
    db.query(
        `DELETE s1 FROM settings s1
         INNER JOIN settings s2
             ON s1.restaurant_id = s2.restaurant_id AND s1.id < s2.id`,
        (dedupeErr, result) => {
            if (dedupeErr) {
                console.error("Settings dedupe error:", dedupeErr.message);
                return;
            }
            if (result && result.affectedRows) {
                console.log(`Settings: removed ${result.affectedRows} duplicate row(s).`);
            }
            db.query(
                "ALTER TABLE settings ADD UNIQUE KEY uq_settings_restaurant (restaurant_id)",
                (alterErr) => {
                    if (alterErr) console.error("Settings unique-key migration error:", alterErr.message);
                    else console.log("Settings restaurant_id unique key added.");
                }
            );
        }
    );
});

// Per-bill charges, itemised against the order that carries them. See
// migrations/008_order_charges.sql for why they are stored rather than living
// only on the receipt.
db.query(`
    CREATE TABLE IF NOT EXISTS order_charges (
        id          INT AUTO_INCREMENT PRIMARY KEY,
        order_id    INT NOT NULL,
        charge_name VARCHAR(100) NOT NULL,
        amount      DECIMAL(10,2) NOT NULL DEFAULT 0,
        created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        KEY idx_order_charges_order (order_id),
        CONSTRAINT fk_order_charges_order
            FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
    )
`, (err) => {
    if (err) console.error("order_charges table migration error:", err.message);
    else console.log("Order charges table ready.");
});

// orders.charges_total — the rolled-up per-bill charges, so grand_total is the
// whole amount owed and no report has to join to find it.
db.query(`
    SELECT COLUMN_NAME
    FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'orders'
      AND COLUMN_NAME = 'charges_total'
`, (err, rows) => {
    if (err) {
        console.error("orders.charges_total check error:", err.message);
        return;
    }
    if (rows && rows.length) {
        console.log("Orders charges_total column ready.");
        return;
    }
    db.query(
        `ALTER TABLE orders
         ADD COLUMN charges_total DECIMAL(10,2) NOT NULL DEFAULT 0 AFTER service_charge`,
        (alterErr) => {
            if (alterErr) console.error("orders.charges_total migration error:", alterErr.message);
            else console.log("Orders charges_total column added.");
        }
    );
});

// Add a boot-migration column only if it is missing, retrying on a transient
// lock/deadlock. Several of these column migrations fire at once on boot; on a
// brand-new database that means concurrent ALTERs on related tables (orders and
// its child order_items), which InnoDB can momentarily deadlock on metadata
// locks ("Deadlock found when trying to get lock; try restarting transaction").
// It also never uses a positional `AFTER` clause, so one migration can't race on
// a column another migration has not added yet (column position is cosmetic; the
// app and the sync engine read columns by name). Both failure modes were seen on
// a fresh till: order_items.no_discount deadlocked, and orders.item_edited failed
// with "Unknown column 'no_kitchen'" because it ran before no_kitchen was added.
function addColumnIfMissing(table, column, definition, attempt = 1) {
    db.query(
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
        [table, column],
        (err, rows) => {
            if (err) { console.error(`${table}.${column} check error:`, err.message); return; }
            if (rows && rows.length) { console.log(`${table}.${column} column ready.`); return; }
            db.query(
                `ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${definition}`,
                (alterErr) => {
                    if (!alterErr) { console.log(`${table}.${column} column added.`); return; }
                    const transient =
                        alterErr.errno === 1213 || alterErr.errno === 1205 ||
                        alterErr.code === "ER_LOCK_DEADLOCK" || alterErr.code === "ER_LOCK_WAIT_TIMEOUT";
                    if (transient && attempt <= 5) {
                        console.warn(`${table}.${column} migration retry ${attempt} (lock): ${alterErr.message}`);
                        setTimeout(() => addColumnIfMissing(table, column, definition, attempt + 1), attempt * 400);
                    } else {
                        console.error(`${table}.${column} migration error:`, alterErr.message);
                    }
                }
            );
        }
    );
}

// orders.no_kitchen — marks a "Bill Only" counter sale (billed, NOT sent to the
// kitchen). Lets the Bills list / reports show "Bill Only" instead of "Counter".
addColumnIfMissing("orders", "no_kitchen", "TINYINT(1) NOT NULL DEFAULT 0");

// orders.item_edited — set only when a SETTLED bill's ITEMS were changed (qty /
// add / remove, which moves the recomputed total off the charged amount). A
// payment-method change or a plain reprint does NOT set it. Drives the "edited"
// tag, and syncs on the order row so the cloud shows it too.
addColumnIfMissing("orders", "item_edited", "TINYINT(1) NOT NULL DEFAULT 0");

// orders.source — the order CHANNEL for billing-only / multi-channel shops:
// Counter / Phone / Swiggy / Zomato / Takeaway (NULL = not tagged, i.e. the
// existing Counter/Dine-In behaviour). Purely a label for the bill + reports;
// no existing logic depends on it, so older shops are unaffected.
db.query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'source'`,
    (err, rows) => {
        if (err) { console.error("orders.source check error:", err.message); return; }
        if (rows && rows.length) { console.log("Orders source column ready."); return; }
        db.query(
            `ALTER TABLE orders ADD COLUMN source VARCHAR(20) NULL AFTER order_type`,
            (alterErr) => {
                if (alterErr) console.error("orders.source migration error:", alterErr.message);
                else console.log("Orders source column added.");
            }
        );
    }
);

// orders.customer_phone — the customer's phone number typed for a PHONE order
// (printed in bold on the bill). NULL for every other order type, so existing
// shops and all other channels are unaffected.
db.query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'customer_phone'`,
    (err, rows) => {
        if (err) { console.error("orders.customer_phone check error:", err.message); return; }
        if (rows && rows.length) { console.log("Orders customer_phone column ready."); return; }
        db.query(
            `ALTER TABLE orders ADD COLUMN customer_phone VARCHAR(20) NULL`,
            (alterErr) => {
                if (alterErr) console.error("orders.customer_phone migration error:", alterErr.message);
                else console.log("Orders customer_phone column added.");
            }
        );
    }
);

// orders.cust_name — the customer's NAME typed for a PHONE order (optional). Kept
// as a plain field on the order (not the salon `customers` table, which demands a
// 10-digit mobile + a mandatory name). NULL for every other order type. Named
// cust_name, not customer_name, to avoid clashing with the c.customer_name the
// order list queries already select from the customers join.
db.query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'cust_name'`,
    (err, rows) => {
        if (err) { console.error("orders.cust_name check error:", err.message); return; }
        if (rows && rows.length) { console.log("Orders cust_name column ready."); return; }
        db.query(
            `ALTER TABLE orders ADD COLUMN cust_name VARCHAR(150) NULL`,
            (alterErr) => {
                if (alterErr) console.error("orders.cust_name migration error:", alterErr.message);
                else console.log("Orders cust_name column added.");
            }
        );
    }
);

// orders.customer_address / customer_locality — the delivery ADDRESS and LOCALITY
// typed on a PHONE order (both optional). Saved so a returning number auto-fills
// them, and printed on the bill. NULL for every other order type / shop, so
// existing shops and channels are unaffected.
addColumnIfMissing("orders", "customer_address", "VARCHAR(255) NULL");
addColumnIfMissing("orders", "customer_locality", "VARCHAR(150) NULL");

// printer_settings.order_channels — CSV of the OPTIONAL order channels an admin
// turned on for the shop (takeaway,phone,swiggy,zomato). Counter + Table are
// always available and are NOT stored here. NULL/empty = none of the optional
// channels (exactly today's screen), so existing shops are unaffected.
db.query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'printer_settings' AND COLUMN_NAME = 'order_channels'`,
    (err, rows) => {
        if (err) { console.error("printer_settings.order_channels check error:", err.message); return; }
        if (rows && rows.length) { console.log("printer_settings order_channels column ready."); return; }
        db.query(
            `ALTER TABLE printer_settings ADD COLUMN order_channels VARCHAR(100) NULL AFTER printer_mode`,
            (alterErr) => {
                if (alterErr) console.error("printer_settings.order_channels migration error:", alterErr.message);
                else console.log("printer_settings order_channels column added.");
            }
        );
    }
);

// order_items.no_discount — a salon line the desk chose to KEEP at full price
// while discounting the rest of the bill ("Selected services" discount mode).
// The bill's discount is worked out on the included lines only; this one stays
// whole. 0 = discountable (default, and how every restaurant bill behaves).
// Syncs on the order_items row so the cloud agrees.
addColumnIfMissing("order_items", "no_discount", "TINYINT(1) NOT NULL DEFAULT 0");

// orders.online_ref — the Swiggy/Zomato order NUMBER for a captured online
// order, so a reprint doesn't book a second bill (dedupe = source + online_ref).
// NULL for every ordinary bill, so nothing changes for them. Rides the orders
// up-sync (read by name) into the cloud for reports.
addColumnIfMissing("orders", "online_ref", "VARCHAR(40) NULL");

// settings.gpay_number — a shop's GPay/UPI number, shown at the bottom of the
// WhatsApp bill sent for a Phone order (Anandhi). NULL for shops that don't set
// it. Rides the settings down-sync (cloud -> till) with the rest of settings.
addColumnIfMissing("settings", "gpay_number", "VARCHAR(20) NULL");

// online_item_map — links a Swiggy/Zomato PRINTED item name to one of this
// shop's menu_items, so a captured online order can be booked against the real
// menu (stock + reports). v1: LOCAL to the till (NOT in the sync registry), set
// from the till's admin screen. No FK constraints so a boot on a fresh DB can't
// deadlock on metadata locks; the model validates menu_item_id per restaurant.
db.query(`
    CREATE TABLE IF NOT EXISTS online_item_map (
        id INT NOT NULL AUTO_INCREMENT,
        restaurant_id INT NOT NULL,
        platform VARCHAR(16) NOT NULL,
        external_name VARCHAR(191) NOT NULL,
        menu_item_id INT NOT NULL,
        created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uq_online_item_map (restaurant_id, platform, external_name),
        KEY idx_online_item_map_rest (restaurant_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
`, (err) => {
    if (err) console.error("online_item_map table migration error:", err.message);
});

// settings.discount_per_item — the owner's choice of how a front-desk discount
// is applied: 0 = whole bill (default), 1 = the desk picks which services the
// discount covers (a round tick per service, excluded ones stay full price).
// On the synced `settings` table so the till gets it.
db.query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'settings' AND COLUMN_NAME = 'discount_per_item'`,
    (err, rows) => {
        if (err) { console.error("settings.discount_per_item check error:", err.message); return; }
        if (rows && rows.length) { console.log("Settings discount_per_item column ready."); return; }
        db.query(
            `ALTER TABLE settings ADD COLUMN discount_per_item TINYINT(1) NOT NULL DEFAULT 0`,
            (alterErr) => {
                if (alterErr) console.error("settings.discount_per_item migration error:", alterErr.message);
                else console.log("Settings discount_per_item column added.");
            }
        );
    }
);

db.query(`
    SELECT COLUMN_NAME
    FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'categories'
      AND COLUMN_NAME IN ('start_time', 'end_time')
`, (err, rows) => {
    if (err) {
        console.error("Categories timing migration check error:", err.message);
        return;
    }

    const existingColumns = new Set(
        (rows || []).map((row) => row.COLUMN_NAME)
    );
    const alterClauses = [];

    if (!existingColumns.has("start_time")) {
        alterClauses.push("ADD COLUMN start_time TIME NULL AFTER status");
    }

    if (!existingColumns.has("end_time")) {
        alterClauses.push("ADD COLUMN end_time TIME NULL AFTER start_time");
    }

    if (alterClauses.length === 0) {
        console.log("Categories timing columns ready.");
        return;
    }

    db.query(
        `ALTER TABLE categories ${alterClauses.join(", ")}`,
        (alterErr) => {
            if (alterErr) {
                console.error("Categories timing migration error:", alterErr.message);
            } else {
                console.log("Categories timing columns ready.");
            }
        }
    );
});

db.query(`
    SELECT DATA_TYPE
    FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'restaurants'
      AND COLUMN_NAME = 'logo'
`, (err, rows) => {
    if (err) {
        console.error("Restaurants logo column check error:", err.message);
        return;
    }
    const currentType = (rows && rows[0]?.DATA_TYPE) ? rows[0].DATA_TYPE.toLowerCase() : "";
    if (currentType !== "longtext" && currentType !== "mediumtext") {
        db.query(`ALTER TABLE restaurants MODIFY COLUMN logo LONGTEXT DEFAULT NULL`, (alterErr) => {
            if (alterErr) console.error("Restaurants logo column alter error:", alterErr.message);
            else console.log("Restaurants logo column upgraded to LONGTEXT.");
        });
    } else {
        console.log("Restaurants logo column ready.");
    }
});

// ── 016: the owner's discount rule (settings) + a bill's discount rate (orders) ──
// `settings` syncs cloud → till, so the rule reaches the front desk. See
// migrations/016_salon_discounts.sql.
db.query(`
    SELECT TABLE_NAME, COLUMN_NAME
    FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND ((TABLE_NAME = 'settings'
            AND COLUMN_NAME IN ('discount_enabled', 'discount_max_percent', 'discount_max_amount'))
        OR (TABLE_NAME = 'orders' AND COLUMN_NAME = 'discount_percent'))
`, (err, rows) => {
    if (err) { console.error("Discount column check error:", err.message); return; }
    const has = new Set((rows || []).map((r) => `${r.TABLE_NAME}.${r.COLUMN_NAME}`));

    const settingsClauses = [];
    if (!has.has("settings.discount_enabled"))     settingsClauses.push("ADD COLUMN discount_enabled TINYINT(1) NOT NULL DEFAULT 0");
    if (!has.has("settings.discount_max_percent")) settingsClauses.push("ADD COLUMN discount_max_percent DECIMAL(5,2) NOT NULL DEFAULT 0.00");
    if (!has.has("settings.discount_max_amount"))  settingsClauses.push("ADD COLUMN discount_max_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00");
    if (settingsClauses.length) {
        db.query(`ALTER TABLE settings ${settingsClauses.join(", ")}`, (e) => {
            if (e) console.error("Settings discount columns migration error:", e.message);
            else console.log("Settings discount columns added.");
        });
    }

    if (!has.has("orders.discount_percent")) {
        db.query("ALTER TABLE orders ADD COLUMN discount_percent DECIMAL(5,2) NULL DEFAULT NULL AFTER discount", (e) => {
            if (e) console.error("orders.discount_percent migration error:", e.message);
            else console.log("Orders discount_percent column added.");
        });
    }

    if (!settingsClauses.length && has.has("orders.discount_percent")) console.log("Discount columns ready.");
});

// ── 018: salon bills — printer or not, and the owner's WhatsApp message ──
// On the synced `settings` table, so the till gets them. See
// migrations/018_salon_whatsapp_bills.sql.
db.query(`
    SELECT COLUMN_NAME
    FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'settings'
      AND COLUMN_NAME IN ('bill_delivery', 'whatsapp_template', 'whatsapp_via')
`, (err, rows) => {
    if (err) { console.error("WhatsApp bill column check error:", err.message); return; }
    const has = new Set((rows || []).map((r) => r.COLUMN_NAME));
    const clauses = [];
    if (!has.has("bill_delivery"))     clauses.push("ADD COLUMN bill_delivery VARCHAR(20) NOT NULL DEFAULT 'printer_optional'");
    if (!has.has("whatsapp_template")) clauses.push("ADD COLUMN whatsapp_template TEXT NULL");
    // 019: salon-wide default for which WhatsApp bills open in ('web' | 'app').
    if (!has.has("whatsapp_via"))      clauses.push("ADD COLUMN whatsapp_via VARCHAR(10) NOT NULL DEFAULT 'web'");
    if (!clauses.length) { console.log("WhatsApp bill columns ready."); return; }
    db.query(`ALTER TABLE settings ${clauses.join(", ")}`, (e) => {
        if (e) console.error("WhatsApp bill columns migration error:", e.message);
        else console.log("WhatsApp bill columns added.");
    });
});

// ── Settings table: add missing columns if they don't exist ─────
db.query(`
    SELECT COLUMN_NAME
    FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'settings'
      AND COLUMN_NAME IN ('time_zone', 'opening_time', 'closing_time', 'restaurant_status')
`, (err, rows) => {
    if (err) { console.error("Settings column check error:", err.message); return; }
    const existing = new Set((rows || []).map((r) => r.COLUMN_NAME));
    const clauses = [];
    if (!existing.has("time_zone"))         clauses.push("ADD COLUMN time_zone VARCHAR(50) DEFAULT 'Asia/Kolkata' AFTER invoice_footer");
    if (!existing.has("opening_time"))      clauses.push("ADD COLUMN opening_time TIME NULL AFTER time_zone");
    if (!existing.has("closing_time"))      clauses.push("ADD COLUMN closing_time TIME NULL AFTER opening_time");
    if (!existing.has("restaurant_status")) clauses.push("ADD COLUMN restaurant_status VARCHAR(10) DEFAULT 'Open' AFTER closing_time");
    if (clauses.length === 0) { console.log("Settings columns ready."); return; }
    db.query(`ALTER TABLE settings ${clauses.join(", ")}`, (e) => {
        if (e) console.error("Settings column migration error:", e.message);
        else console.log("Settings columns added.");
    });
});

// ── Payment settings table ─────────────────────────────────────
db.query(`
    CREATE TABLE IF NOT EXISTS payment_settings (
        id              INT AUTO_INCREMENT PRIMARY KEY,
        restaurant_id   INT NOT NULL UNIQUE,
        cash_enabled    TINYINT(1) DEFAULT 1,
        upi_enabled     TINYINT(1) DEFAULT 1,
        card_enabled    TINYINT(1) DEFAULT 1,
        other_enabled   TINYINT(1) DEFAULT 0,
        upi_id          VARCHAR(120) DEFAULT NULL,
        created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        CONSTRAINT fk_payment_settings_restaurant
            FOREIGN KEY (restaurant_id) REFERENCES restaurants(id) ON DELETE CASCADE
    )
`, (err) => {
    if (err) console.error("Payment settings table migration error:", err.message);
    else console.log("Payment settings table ready.");
});

// ── Security settings table ────────────────────────────────────
db.query(`
    CREATE TABLE IF NOT EXISTS security_settings (
        id                          INT AUTO_INCREMENT PRIMARY KEY,
        restaurant_id               INT NOT NULL UNIQUE,
        session_timeout_hours       INT DEFAULT 8,
        discount_approval           TINYINT(1) DEFAULT 0,
        refund_approval             TINYINT(1) DEFAULT 0,
        cancel_order_approval       TINYINT(1) DEFAULT 0,
        menu_price_change_approval  TINYINT(1) DEFAULT 0,
        created_at                  TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at                  TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        CONSTRAINT fk_security_settings_restaurant
            FOREIGN KEY (restaurant_id) REFERENCES restaurants(id) ON DELETE CASCADE
    )
`, (err) => {
    if (err) console.error("Security settings table migration error:", err.message);
    else console.log("Security settings table ready.");
});

// ── Order Number Format settings table ─────────────────────────
// How new order numbers are built, per restaurant. See
// migrations/022_order_number_format.sql. current_sequence is the last issued
// number for the current sequence bucket (sequence_reset_key records which
// bucket that is — a calendar day for "daily", a year-month for "monthly", and
// an empty string meaning "never"). utils/orderNumber.js advances it inside a
// transaction with SELECT ... FOR UPDATE so two tills issuing an order at the
// same instant cannot hand out the same number.
db.query(`
    CREATE TABLE IF NOT EXISTS order_number_settings (
        id                   INT AUTO_INCREMENT PRIMARY KEY,
        restaurant_id        INT NOT NULL UNIQUE,
        prefix               VARCHAR(20) NOT NULL DEFAULT 'ORD',
        starting_number      INT NOT NULL DEFAULT 1,
        digits               INT NOT NULL DEFAULT 4,
        reset_mode           VARCHAR(10) NOT NULL DEFAULT 'never',
        current_sequence     INT NOT NULL DEFAULT 0,
        sequence_reset_key   VARCHAR(10) DEFAULT NULL,
        created_at           TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at           TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        CONSTRAINT fk_order_number_settings_restaurant
            FOREIGN KEY (restaurant_id) REFERENCES restaurants(id) ON DELETE CASCADE
    )
`, (err) => {
    if (err) console.error("Order number settings table migration error:", err.message);
    else console.log("Order number settings table ready.");
});

// ── Seed default permissions if the table is empty ─────────────
db.query("SELECT COUNT(*) AS cnt FROM permissions", (err, rows) => {
    if (err) return;
    if (rows[0].cnt > 0) return;
    const defaults = [
        ["View Orders", "Orders"], ["Create Orders", "Orders"], ["Edit Orders", "Orders"], ["Cancel Orders", "Orders"],
        ["View Tables", "Tables"], ["Manage Tables", "Tables"],
        ["View Payments", "Payments"], ["Process Payments", "Payments"], ["Refund Payment", "Payments"],
        ["View Reports", "Reports"], ["Export Reports", "Reports"],
        ["View Menu", "Menu"], ["Manage Menu", "Menu"],
        ["View Employees", "Employees"], ["Manage Employees", "Employees"],
        ["View Categories", "Categories"], ["Manage Categories", "Categories"],
        ["View Customers", "Customers"], ["Manage Customers", "Customers"],
        ["Manage Settings", "Settings"], ["Manage Printer Settings", "Settings"],
        ["View Kitchen Display", "Kitchen"], ["Manage Kitchen", "Kitchen"],
        ["View Charges", "Charges"], ["Manage Charges", "Charges"],
        ["View Billing Format", "Billing"], ["Manage Billing Format", "Billing"]
    ];
    db.query("INSERT INTO permissions (permission_name, module_name) VALUES ?", [defaults], (e) => {
        if (e) console.error("Permission seed error:", e.message);
        else console.log("Default permissions seeded.");
    });
});

// ── Seed default roles for restaurants that have none ───────────
db.query(`
    SELECT r.id FROM restaurants r
    LEFT JOIN roles ro ON ro.restaurant_id = r.id
    WHERE ro.id IS NULL AND r.deleted_at IS NULL
`, (err, rows) => {
    if (err || !rows || rows.length === 0) return;
    const roleNames = ["Admin", "Cashier", "Waiter", "Kitchen"];
    rows.forEach(({ id }) => {
        const vals = roleNames.map((name) => [id, name, `${name} role`]);
        db.query("INSERT INTO roles (restaurant_id, role_name, description) VALUES ?", [vals], (e) => {
            if (e) console.error(`Role seed error for restaurant ${id}:`, e.message);
        });
    });
    console.log("Default roles seeded for restaurants without roles.");
});

/*
|--------------------------------------------------------------------------
| Global Middleware
|--------------------------------------------------------------------------
| IMPORTANT:
| CORS and express.json() must be registered BEFORE all API routes.
*/

app.use(cors({
    origin: [
        "http://localhost:3000",
        "http://localhost:3001",
        "http://localhost:3002",
        // Capacitor app origins — Android uses https://localhost with
        // androidScheme "https", iOS uses capacitor://localhost.
        "https://localhost",
        "capacitor://localhost"
    ],
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    credentials: true
}));

app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));

// Serve the built React app so ONE machine (the cashier PC) hosts both the UI
// and the API on http://<lan-ip>:5000. On the cloud, nginx serves the build and
// only proxies /api here, so this static layer is dormant there — harmless.
//
// In development the frontend runs separately on :3000, so set SERVE_CLIENT=false
// in backend/.env to keep :5000 API-only (no stale login page served here).
const buildDir = path.join(__dirname, "..", "build");
const serveClient = process.env.SERVE_CLIENT !== "false";
if (serveClient) {
    app.use(express.static(buildDir));
}

const adminRoutes = require("./routes/adminRoutes");



/*
|--------------------------------------------------------------------------
| Import Routes
|--------------------------------------------------------------------------
*/
const superAdminRoutes = require("./routes/superAdminRoutes");
const menuRoutes = require("./routes/menuRoutes");
const chargeRoutes = require("./routes/chargeRoutes");
const billingFormatRoutes = require("./routes/billingFormatRoutes");
const systemRoutes = require("./routes/systemRoutes");
const syncRoutes = require("./routes/syncRoutes");
const activationRoutes = require("./routes/activationRoutes");
const kitchenFormatRoutes = require("./routes/kitchenFormatRoutes");
const printerSettingRoutes = require("./routes/printerSettingRoutes");
const printRoutes = require("./routes/printRoutes");
const settingsRoutes = require("./routes/settingsRoutes");
const inventoryRoutes = require("./routes/inventoryRoutes");
const dayRoutes = require("./routes/dayRoutes");
const notificationRoutes = require("./routes/notificationRoutes");
const cloudReportRoutes = require("./routes/cloudReportRoutes");
const onlineOrderRoutes = require("./routes/onlineOrderRoutes");

/*
|--------------------------------------------------------------------------
| Register Routes
|--------------------------------------------------------------------------
*/


// Throttle login attempts — the API is reachable from every phone on the WiFi
// and (in the cloud tier) the public internet.
const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: "Too many attempts. Try again later." }
});
app.use("/api/auth/login", authLimiter);

app.use("/api/super-admin", superAdminRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/restaurants", restaurantRoutes);
app.use("/api/employees", employeeRoutes);
app.use("/api/categories", categoryRoutes);
app.use("/api/tables", tableRoutes);
app.use("/api/customers", customerRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/payments", paymentRoutes);
app.use("/api/kitchen", kitchenRoutes);
app.use("/api/dashboard", dashboardRoutes);
app.use("/api/reports", reportRoutes);
app.use("/api/auth", authRoutes);
app.use("/api/menu", menuRoutes);
app.use("/api/charges", chargeRoutes);
app.use("/api/billing", billingFormatRoutes);
app.use("/api/system", systemRoutes);
app.use("/api/sync", syncRoutes);
app.use("/api/activate", activationRoutes);
app.use("/api/kitchen-format", kitchenFormatRoutes);
app.use("/api/printer-settings", printerSettingRoutes);
app.use("/api/print", printRoutes);
app.use("/api/settings", settingsRoutes);
app.use("/api/inventory", inventoryRoutes);
app.use("/api/day", dayRoutes);
app.use("/api/notifications", notificationRoutes);
// Till-side proxy: a cashier's window onto this shop's full cloud reports.
app.use("/api/cloud-reports", cloudReportRoutes);
app.use("/api/online-orders", onlineOrderRoutes);
/*
|--------------------------------------------------------------------------
| Test Route
|--------------------------------------------------------------------------
*/

app.get("/", (req, res) => {

    res.json({
        message: "InWallz Billing Backend Running"
    });

});

/*
|--------------------------------------------------------------------------
| Start Server
|--------------------------------------------------------------------------
*/


app.get("/test", (req, res) => {
    res.json({
        message: "Test route working"
    });
});

/*
|--------------------------------------------------------------------------
| Health Check
|--------------------------------------------------------------------------
| Hit by the app on launch to decide whether the device is on the restaurant
| network. Deliberately unauthenticated and cheap — reaching it at all is the
| answer, so it must not touch the database.
*/

app.get("/api/health", (req, res) => {
    res.json({
        success: true,
        service: "inwallz-billing"
    });
});

// SPA fallback: any non-API GET returns index.html so React Router deep links
// (e.g. /cashier) work on a refresh. Must come after all API routes. Written as
// middleware rather than app.get("*") for Express 5 path-matching compatibility.
app.use((req, res, next) => {
    if (serveClient && req.method === "GET" && !req.path.startsWith("/api")) {
        return res.sendFile(path.join(buildDir, "index.html"), (err) => {
            if (err) next();
        });
    }
    next();
});

// Global Error Handler (must be registered last)
app.use(errorHandler);

const PORT = process.env.PORT || 5000;

app.listen(PORT, () => {
    console.log(`🚀 Server Running on Port ${PORT}`);
    // Only the local node (SYNC_ROLE=local) runs the sync worker; the cloud
    // just exposes the /api/sync endpoints.
    require("./sync/syncWorker").start();
    // Self-heal "paid but stuck Pending" orders on EVERY node (cloud + till), so a
    // payment whose order-completion write didn't land can't leave the dashboard's
    // Sales and Collection out of step.
    require("./sync/reconcilePaid").start();
});
