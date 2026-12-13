/*
|--------------------------------------------------------------------------
| Sync table registry
|--------------------------------------------------------------------------
| One place that describes, for every syncable table:
|   - direction: "up"   = restaurant-owned, pushed restaurant -> cloud
|                "down" = admin-owned, pulled cloud -> restaurant
|                "both" = restaurant-owned AND mirrored back down, so a fresh
|                         or reinstalled till re-inherits the shop's own rows
|                         (e.g. customers: created at the till, but a new PC
|                         must get the existing customer list back).
|   - fks: foreign-key column -> the table it points at.
|
| Rows are identified across databases by `uuid` (see migrations/syncColumns.js).
| Because each database keeps its own INT primary keys, every foreign key must
| be translated on transfer: the sender emits the PARENT's uuid, the receiver
| resolves it back to its own local INT id. So sync must process tables in
| dependency order (parents before children) — hence the array order below.
*/

// Ordered parents-first so a child's FK parents always exist on the receiver.
const SYNC_ORDER = [
    { table: "restaurants",     direction: "down", fks: {} },
    { table: "categories",      direction: "down", fks: { restaurant_id: "restaurants" } },
    // "both": customers are created at the till and pushed up like any
    // restaurant-owned row, but ALSO pulled back down so a fresh/reinstalled PC
    // re-inherits the shop's existing customers (phone-number lookup then fills
    // the name again). No sync loop: upserts copy updated_at verbatim (never
    // bump it), so a row settles once synced_at catches up to updated_at.
    // Listed after restaurants (its FK parent) so a down-pull resolves cleanly.
    { table: "customers",       direction: "both", fks: { restaurant_id: "restaurants" } },
    // Tables are managed centrally (admin) and pulled down, so a fresh node
    // inherits them. Occupancy status is set locally and simply isn't pushed up.
    { table: "dining_tables",   direction: "down", fks: { restaurant_id: "restaurants" } },
    { table: "roles",           direction: "down", fks: { restaurant_id: "restaurants" } },
    { table: "settings",        direction: "down", fks: { restaurant_id: "restaurants" } },
    // Enabled payment methods + the default method: owner config, flows cloud -> till.
    { table: "payment_settings", direction: "down", fks: { restaurant_id: "restaurants" } },
    { table: "charges",         direction: "down", fks: { restaurant_id: "restaurants" } },
    { table: "bill_formats",    direction: "down", fks: { restaurant_id: "restaurants" } },
    { table: "kitchen_formats", direction: "down", fks: { restaurant_id: "restaurants" } },
    // keepLocal: the printers are chosen on the till they're plugged into and
    // never exist on the cloud, so a pull must not overwrite them with the cloud
    // row's empty values (it did — changing the printer setup online, or
    // re-activating a till, wiped the till's saved printers). The mode and the
    // waiter toggle still come from the cloud.
    { table: "printer_settings", direction: "down", fks: { restaurant_id: "restaurants" }, keepLocal: ["cashier_printer", "kitchen_printer"] },
    // Order-number FORMAT flows cloud -> till (owner config). keepLocal on the
    // running counter, so a pull carries prefix/start/digits/reset_mode but never
    // overwrites the till's own current_sequence — each till advances its own run
    // of numbers, and the cloud's copy stays whatever it last issued.
    { table: "order_number_settings", direction: "down", fks: { restaurant_id: "restaurants" }, keepLocal: ["current_sequence", "sequence_reset_key"] },
    // Salon products/stock. "both" (like customers): they are created AT THE
    // TILL, so they push up to the cloud (backup) AND pull back down, so a
    // fresh/reinstalled PC re-inherits the shop's products. A sellable product
    // also has a mirror menu_item (inventory_item_id) created locally; that
    // mirror is NOT synced (menu_items stays down-only, so restaurant menus keep
    // the cloud as their single source of truth) — instead each till REBUILDS
    // the mirror from the synced inventory_items after a down-pull (syncWorker ->
    // inventoryModel.reconcileMirrorsAll). Pulled BEFORE menu_items so the
    // reconcile can run once inventory is in. No sync loop: upserts copy
    // updated_at verbatim, so rows settle once synced_at catches up.
    { table: "inventory_items",     direction: "both", fks: { restaurant_id: "restaurants", category_id: "categories" } },
    { table: "menu_items",      direction: "down", fks: { restaurant_id: "restaurants", category_id: "categories", inventory_item_id: "inventory_items" } },
    { table: "users",           direction: "down", fks: { restaurant_id: "restaurants", created_by: "users" } },
    // stylist_id (014) points at users, which a till already has from the pull.
    { table: "orders",          direction: "up",   fks: { restaurant_id: "restaurants", customer_id: "customers", table_id: "dining_tables", stylist_id: "users", employee_id: "users" } },
    { table: "order_items",     direction: "up",   fks: { order_id: "orders", menu_item_id: "menu_items", stylist_id: "users" } },
    { table: "payments",        direction: "up",   fks: { restaurant_id: "restaurants", order_id: "orders" } },
    // Day close / cash-up snapshots: written at the till, pushed up for reports.
    { table: "day_closures",    direction: "up",   fks: { restaurant_id: "restaurants", opened_by: "users", closed_by: "users" } },
    // Stock movements last (down): reference inventory_items (pulled above).
    { table: "inventory_movements", direction: "down", fks: { restaurant_id: "restaurants", inventory_item_id: "inventory_items", created_by: "users" } },
    // Owner alerts (up): raised at the till, pulled into the cloud for the owner's
    // phone app. Only a restaurant FK, so they never wait on another table.
    { table: "notifications", direction: "up", fks: { restaurant_id: "restaurants" } }
];

const BY_TABLE = Object.fromEntries(SYNC_ORDER.map((t) => [t.table, t]));

// "both" tables are in BOTH lists: pushed up AND pulled down. Order is kept
// from SYNC_ORDER so a child's FK parents are always processed first.
const UP_TABLES = SYNC_ORDER.filter((t) => t.direction === "up" || t.direction === "both").map((t) => t.table);
const DOWN_TABLES = SYNC_ORDER.filter((t) => t.direction === "down" || t.direction === "both").map((t) => t.table);

// UP tables carry synced_at; DOWN tables do not.
module.exports = { SYNC_ORDER, BY_TABLE, UP_TABLES, DOWN_TABLES };
