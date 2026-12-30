const db = require("../config/db").promise();

/*
|--------------------------------------------------------------------------
| Sync schema columns (Option 2: keep INT PKs, add a uuid for cross-DB identity)
|--------------------------------------------------------------------------
| Adds, idempotently, the columns the offline/online sync engine needs:
|   uuid       — global identity so two restaurants' rows never collide
|   deleted_at — soft delete, so deletions can sync (NULL = live)
|   synced_at  — UP tables only: NULL = not yet pushed to the cloud
|   updated_at — added where missing, for change detection
|
| Runs on boot after the inline table migrations. Safe to run repeatedly.
| A table that does not exist yet is skipped (a fresh DB gets these columns
| baked into the schema dump used by the installer).
*/

// up: true  = restaurant-owned, syncs UP to the cloud (gets synced_at)
// up: false = admin-owned, syncs DOWN to the restaurant
const SYNC_TABLES = {
    orders:          { up: true },
    order_items:     { up: true },
    payments:        { up: true },
    day_closures:    { up: true },
    dining_tables:   { up: true },
    customers:       { up: true },
    restaurants:     { up: false },
    categories:      { up: false },
    menu_items:      { up: false },
    charges:         { up: false },
    bill_formats:    { up: false },
    kitchen_formats: { up: false },
    printer_settings: { up: false },
    users:           { up: false },
    roles:           { up: false },
    settings:        { up: false },
    // Which payment methods are enabled + the default method: owner config, syncs
    // DOWN to the till.
    payment_settings: { up: false },
    // The order-number FORMAT is owner config (set in the cloud admin) and syncs
    // DOWN to the till. Its running counter columns (current_sequence /
    // sequence_reset_key) are kept LOCAL by syncTables so each till advances its
    // own sequence — see the keepLocal there.
    order_number_settings: { up: false },
    // Salon products/stock are created AT THE TILL, so inventory_items is
    // bidirectional ("both" in syncTables): it needs synced_at for the up-leg,
    // so a till's products back up to the cloud and a fresh PC re-inherits them.
    inventory_items:     { up: true },
    inventory_movements: { up: false },
    // Owner alerts raised at the till, pushed up to the cloud for the phone app.
    notifications:       { up: true }
};

async function tableExists(table) {
    const [rows] = await db.query(
        `SELECT 1 FROM INFORMATION_SCHEMA.TABLES
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? LIMIT 1`,
        [table]
    );
    return rows.length > 0;
}

async function columnExists(table, column) {
    const [rows] = await db.query(
        `SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1`,
        [table, column]
    );
    return rows.length > 0;
}

async function indexExists(table, indexName) {
    const [rows] = await db.query(
        `SELECT 1 FROM INFORMATION_SCHEMA.STATISTICS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1`,
        [table, indexName]
    );
    return rows.length > 0;
}

async function ensureColumn(table, column, definition) {
    if (!(await columnExists(table, column))) {
        await db.query(`ALTER TABLE \`${table}\` ADD COLUMN ${column} ${definition}`);
    }
}

async function ensureUuid(table) {
    // 1) add nullable, 2) backfill each existing row with a distinct UUID,
    // 3) make NOT NULL with an expression default so future inserts auto-fill,
    // 4) add a UNIQUE index.
    if (!(await columnExists(table, "uuid"))) {
        await db.query(`ALTER TABLE \`${table}\` ADD COLUMN uuid CHAR(36) NULL`);
    }
    await db.query(`UPDATE \`${table}\` SET uuid = (UUID()) WHERE uuid IS NULL`);
    await db.query(`ALTER TABLE \`${table}\` MODIFY COLUMN uuid CHAR(36) NOT NULL DEFAULT (UUID())`);
    const idx = `uq_${table}_uuid`;
    if (!(await indexExists(table, idx))) {
        await db.query(`ALTER TABLE \`${table}\` ADD UNIQUE INDEX \`${idx}\` (uuid)`);
    }
}

async function runSyncSchema() {
    // 013: restaurant or salon. First, because login reads it. Every existing
    // tenant is a restaurant, hence the default; `restaurants` syncs down, so a
    // till picks the value up from the cloud row.
    if (await tableExists("restaurants")) {
        await ensureColumn("restaurants", "business_type", "VARCHAR(20) NOT NULL DEFAULT 'restaurant'");
    }

    for (const [table, cfg] of Object.entries(SYNC_TABLES)) {
        if (!(await tableExists(table))) continue;

        await ensureUuid(table);
        await ensureColumn(table, "deleted_at", "TIMESTAMP NULL DEFAULT NULL");

        if (cfg.up) {
            await ensureColumn(table, "synced_at", "TIMESTAMP NULL DEFAULT NULL");
        }

        if (!(await columnExists(table, "updated_at"))) {
            await ensureColumn(
                table,
                "updated_at",
                "TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP"
            );
        }
    }

    // The pre-selected payment method at billing (per restaurant). Older DBs
    // predate it; add it idempotently. Default 'Cash' keeps existing tills as-is.
    if (await tableExists("payment_settings")) {
        await ensureColumn("payment_settings", "default_method", "VARCHAR(10) NOT NULL DEFAULT 'Cash'");
    }

    // Automatic (standing) discount applied to every bill — owner config on the
    // settings row (syncs down). 'none' keeps existing tills unchanged.
    if (await tableExists("settings")) {
        await ensureColumn("settings", "discount_auto_type", "VARCHAR(10) NOT NULL DEFAULT 'none'");
        await ensureColumn("settings", "discount_auto_value", "DECIMAL(10,2) NOT NULL DEFAULT 0");
        // POS: tap a menu card to add (hide the + / stepper on the card; reduce in
        // the cart). Off by default; syncs down like the other settings columns.
        await ensureColumn("settings", "menu_tap_to_add", "TINYINT NOT NULL DEFAULT 0");
    }

    // Feature columns from later migrations (002 served, 003 service_charge).
    // A DB set up before those migrations is missing them, which breaks order
    // creation / billing with "Unknown column '...'". Add them idempotently so
    // any older database self-heals on boot.
    if (await tableExists("orders")) {
        await ensureColumn("orders", "service_charge", "DECIMAL(10,2) NOT NULL DEFAULT 0.00");
        // 014: the stylist on a salon bill (a users row, role 'stylist').
        await ensureColumn("orders", "stylist_id", "INT NULL DEFAULT NULL");
        // Online capture: the verbatim Swiggy/Zomato/Ownly slip, so Recent Bills
        // can view/reprint it in the same text. Till-local (up-sync drops it on a
        // cloud that lacks the column — syncEngine allowedColumns).
        await ensureColumn("orders", "online_receipt", "TEXT NULL DEFAULT NULL");

        // 015/021: order_number carries NO unique index. It is a short, human
        // label (ORD-DDMM + daily sequence, no year), so the same string recurs
        // on the same date next year and would collide under any unique index.
        // Row identity is `uuid` (the sync upserts on it), so a repeating
        // order_number can never overwrite another order. Drop every unique index
        // that was ever put on order_number: the legacy global `order_number` and
        // the per-restaurant `uq_orders_restaurant_order` from 015.
        try {
            if (await indexExists("orders", "uq_orders_restaurant_order")) {
                await db.query("ALTER TABLE orders DROP INDEX uq_orders_restaurant_order");
            }
            if (await indexExists("orders", "order_number")) {
                await db.query("ALTER TABLE orders DROP INDEX order_number");
            }
        } catch (e) {
            // Never take the server down over an index change — log and continue.
            console.error("orders order_number index change skipped:", e.message);
        }
    }
    // 017: same story as order numbers (015) for payment numbers. PAY-YYYYMMDD-
    // NNNN restarts per business each day, so two businesses' first payment of a
    // day share PAY-...-0001. A GLOBAL unique index on payment_number made the
    // second business's payment collide on the cloud. Make it per-restaurant.
    if (await tableExists("payments")) {
        try {
            if (!(await indexExists("payments", "uq_payments_restaurant_payment"))) {
                await db.query(
                    "ALTER TABLE payments ADD UNIQUE INDEX uq_payments_restaurant_payment (restaurant_id, payment_number)"
                );
            }
            if (await indexExists("payments", "payment_number")) {
                await db.query("ALTER TABLE payments DROP INDEX payment_number");
            }
        } catch (e) {
            console.error("payments payment_number index reshape skipped:", e.message);
        }
        // Anandhi (and any shop) can take Bharath Pay / GPay. The payment_method
        // enum shipped with only Cash/Card/UPI/Wallet/Bank Transfer/Split, so those
        // two button values were REJECTED in strict SQL mode — the payment couldn't
        // store "Bharath Pay"/"GPay" and the bill fell back to UPI/Cash. Extend the
        // enum idempotently so the chosen method is stored verbatim (the bill prints
        // it exactly, and the dashboard's Bharath/GPay buckets fill).
        try {
            const [pmCol] = await db.query("SHOW COLUMNS FROM payments LIKE 'payment_method'");
            const pmType = (pmCol[0] && pmCol[0].Type) || "";
            if (pmType && (!/Bharath Pay/i.test(pmType) || !/GPay/i.test(pmType))) {
                await db.query(
                    "ALTER TABLE payments MODIFY payment_method " +
                    "ENUM('Cash','Card','UPI','Wallet','Bank Transfer','Split','Bharath Pay','GPay') NOT NULL"
                );
                console.log("payments.payment_method enum extended (+Bharath Pay, +GPay)");
            }
        } catch (e) {
            console.error("payments payment_method enum extend skipped:", e.message);
        }
    }
    if (await tableExists("order_items")) {
        await ensureColumn("order_items", "served", "TINYINT(1) NOT NULL DEFAULT 0");
        // Per-service stylist (salon): a bill can have services by different
        // stylists, so each line names who did it. NULL falls back to the bill's
        // stylist (orders.stylist_id) in reports. Syncs via users.uuid like any FK.
        await ensureColumn("order_items", "stylist_id", "INT NULL DEFAULT NULL");
    }
    if (await tableExists("printer_settings")) {
        // Lets a waiter print + settle a bill directly (Admin toggle); off by
        // default so existing tills keep routing bills through the cashier.
        await ensureColumn("printer_settings", "waiter_can_print_bill", "TINYINT(1) NOT NULL DEFAULT 0");
    }
    // 007: the printer devices the cashier till prints to.
    if (await tableExists("printer_settings")) {
        await ensureColumn("printer_settings", "cashier_printer", "VARCHAR(150) DEFAULT NULL");
        await ensureColumn("printer_settings", "kitchen_printer", "VARCHAR(150) DEFAULT NULL");
    }

    // 010: GST and the service charge became charge rows.
    if (await tableExists("charges")) {
        // Whether charge_role is missing is what marks a database as not yet
        // migrated, so read it BEFORE adding the column.
        const firstRun = !(await columnExists("charges", "charge_role"));

        await ensureColumn("charges", "charge_role", "VARCHAR(10) NOT NULL DEFAULT 'Charge'");
        await ensureColumn("charges", "auto_apply", "TINYINT(1) NOT NULL DEFAULT 0");
        // 011: an auto-applied ordinary charge (packing, AC) can be marked
        // "apply to all, but the cashier can drop it" — it reaches the bill as a
        // pre-selected, removable chip. Default 0 keeps GST/service locked and
        // every existing charge behaving exactly as before.
        await ensureColumn("charges", "removable", "TINYINT(1) NOT NULL DEFAULT 0");
        // 012: for a removable extra, admin decides where it STARTS ticked.
        // Cashier defaults ON (the counter usually adds parcel/packing); the
        // waiter app defaults OFF (they bill what was eaten, ticking an extra
        // only when the customer also parcels).
        await ensureColumn("charges", "preselect_cashier", "TINYINT(1) NOT NULL DEFAULT 1");
        await ensureColumn("charges", "preselect_waiter", "TINYINT(1) NOT NULL DEFAULT 0");

        if (firstRun) await backfillTaxCharges();
    }

    // 022: sellable inventory products. A stock item can be put on bills — it
    // gets a selling price, a category (the salon's own, so it slots into the POS
    // tabs) and a flag. Its mirror menu_item carries inventory_item_id so a sale
    // can be traced back and its stock reduced.
    if (await tableExists("inventory_items")) {
        await ensureColumn("inventory_items", "category_id", "INT NULL DEFAULT NULL");
        await ensureColumn("inventory_items", "sell_on_bills", "TINYINT(1) NOT NULL DEFAULT 0");
        await ensureColumn("inventory_items", "sell_price", "DECIMAL(10,2) NOT NULL DEFAULT 0");
    }
    if (await tableExists("menu_items")) {
        await ensureColumn("menu_items", "inventory_item_id", "INT NULL DEFAULT NULL");
    }

    console.log("Sync schema columns ready.");
}

/*
| One-time backfill for migration 010: turn each existing restaurant's effective
| GST / service rates into the charge rows that now carry them, so no till
| changes what it bills on upgrade. See migrations/010_charge_roles.sql.
|
| Runs only in the pass that first adds charge_role — deleting the seeded GST row
| must not bring it back on the next restart — and only on a node that owns the
| charges table. `charges` syncs cloud -> local, so a local node seeding its own
| rows would end up with two GST charges the moment the cloud's copy arrived.
*/
async function backfillTaxCharges() {

    if (require("../sync/syncConfig").isLocal) {
        console.log("Charge roles: local node, leaving the GST/service backfill to the cloud.");
        return;
    }

    try {
        if (!(await tableExists("restaurants"))) return;

        // The rate each restaurant was effectively billing at: its own if it set
        // one, otherwise the 5% / 2% the biller forced on everyone who left the
        // settings columns at 0.
        const hasSettings = await tableExists("settings");
        const [restaurants] = hasSettings
            ? await db.query(
                `SELECT r.id,
                        COALESCE(s.tax_percentage, 0) AS tax_percentage,
                        COALESCE(s.service_charge, 0) AS service_charge
                 FROM restaurants r
                 LEFT JOIN settings s ON s.restaurant_id = r.id`
            )
            : await db.query("SELECT id, 0 AS tax_percentage, 0 AS service_charge FROM restaurants");

        // Done as two statements rather than an INSERT ... SELECT with a NOT
        // EXISTS on `charges`: MySQL refuses to read the insert target inside
        // its own SELECT (error 1093).
        const [taken] = await db.query(
            "SELECT restaurant_id, charge_role FROM charges WHERE charge_role IN ('Tax', 'Service')"
        );
        const has = new Set(taken.map((t) => `${t.restaurant_id}:${t.charge_role}`));

        // Number() drops trailing zeros on its own, so a name reads "GST 5%" and
        // "GST 12.5%" rather than "GST 5.00%" on every bill.
        const rows = [];
        for (const r of restaurants) {
            const tax = Number(r.tax_percentage) > 0 ? Number(r.tax_percentage) : 5;
            const svc = Number(r.service_charge) > 0 ? Number(r.service_charge) : 2;

            if (!has.has(`${r.id}:Tax`)) {
                rows.push([
                    r.id, `GST ${tax}%`,
                    "Carried over from Settings when GST moved into Charges. Edit or delete it if this restaurant does not charge GST.",
                    "Percentage", "Tax", tax, 1, 1, 1, 1, 0, "Active"
                ]);
            }
            if (!has.has(`${r.id}:Service`)) {
                rows.push([
                    r.id, `Service Charge ${svc}%`,
                    "Carried over from Settings when the service charge moved into Charges. Edit or delete it if this restaurant does not levy one.",
                    // Dine-in only, which is where a service charge belongs and
                    // what the old hardcoded one effectively was.
                    "Percentage", "Service", svc, 1, 1, 0, 0, 0, "Active"
                ]);
            }
        }

        if (!rows.length) {
            console.log("Charge roles: nothing to backfill.");
            return;
        }

        await db.query(
            `INSERT INTO charges
                (restaurant_id, charge_name, description, charge_type, charge_role, amount,
                 auto_apply, applies_dinein, applies_takeaway, applies_delivery, apply_tax, status)
             VALUES ?`,
            [rows]
        );
        console.log(`Charge roles: seeded ${rows.length} GST / service-charge rows from Settings.`);
    } catch (err) {
        // A failed backfill must not stop the server booting — it leaves the
        // restaurant billing no tax, which is loud and correctable, rather than
        // taking the till down mid-service.
        console.error("Charge roles: GST/service backfill failed —", err.message);
    }
}

module.exports = { runSyncSchema, SYNC_TABLES };
