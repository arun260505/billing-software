// onlineOrderModel.js — storage for the Swiggy/Zomato → InWallz bridge.
//
// Two jobs:
//   1. The item MAP: "<platform> printed item name" -> one of this shop's
//      menu_items. A printout only gives us the item's NAME; order_items needs a
//      real menu_item_id, so every online item must be mapped first.
//   2. Small helpers around the online order itself (dedupe by the platform's
//      order number, tag the order row with that number).
//
// v1 scope: the map table `online_item_map` is LOCAL to the till (it is NOT in
// the sync registry). Anandhi is a single-till shop, so the map is set on the
// till. Making it cloud-managed (down-synced, mapping to menu_items.uuid) is a
// later step; kept out of Stage 2 so the sync engine is untouched.

const db = require("../config/db");
// Pure matching helpers live in a DB-free util so they can be unit-tested
// without opening a connection pool. Re-exported below for existing callers.
const { normName, platformLabel, matchItems, matchToMenu } = require("../utils/onlineItemMatch");

// ── item map CRUD (tenant-scoped) ────────────────────────────────────────────

const getMappings = (restaurantId, platform, callback) => {
  const params = [restaurantId];
  let sql =
    "SELECT id, platform, external_name, menu_item_id FROM online_item_map WHERE restaurant_id = ?";
  if (platform) {
    sql += " AND platform = ?";
    params.push(String(platform).toLowerCase());
  }
  sql += " ORDER BY platform, external_name";
  db.query(sql, params, callback);
};

const upsertMapping = (restaurantId, platform, externalName, menuItemId, callback) => {
  const p = String(platform || "").toLowerCase();
  const name = String(externalName || "").trim();
  if (!name) return callback(new Error("Item name is required."));
  if (p !== "swiggy" && p !== "zomato" && p !== "ownly") return callback(new Error("Unknown platform."));

  // Guard: the menu item must belong to THIS restaurant (never map to another
  // shop's item id).
  db.query(
    "SELECT id FROM menu_items WHERE id = ? AND restaurant_id = ? LIMIT 1",
    [menuItemId, restaurantId],
    (err, rows) => {
      if (err) return callback(err);
      if (!rows.length) return callback(new Error("That menu item isn't on this menu."));
      db.query(
        `INSERT INTO online_item_map (restaurant_id, platform, external_name, menu_item_id)
         VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE menu_item_id = VALUES(menu_item_id)`,
        [restaurantId, p, name, menuItemId],
        callback
      );
    }
  );
};

const deleteMapping = (restaurantId, id, callback) => {
  db.query(
    "DELETE FROM online_item_map WHERE id = ? AND restaurant_id = ?",
    [id, restaurantId],
    callback
  );
};

// Menu items for the mapping dropdown.
const getMenuForMapping = (restaurantId, callback) => {
  db.query(
    "SELECT id, item_name AS name, price FROM menu_items WHERE restaurant_id = ? AND deleted_at IS NULL ORDER BY item_name",
    [restaurantId],
    callback
  );
};

// ── online order helpers ─────────────────────────────────────────────────────

// Already booked? Match on the platform (orders.source) + the platform's order
// number (orders.online_ref). Scoped to the restaurant; ignores soft-deleted.
const findByRef = (restaurantId, platform, ref, callback) => {
  if (!ref) return callback(null, null); // no number to dedupe on
  db.query(
    `SELECT id, order_number FROM orders
     WHERE restaurant_id = ? AND source = ? AND online_ref = ? AND deleted_at IS NULL
     LIMIT 1`,
    [restaurantId, platformLabel(platform), String(ref)],
    (err, rows) => {
      if (err) return callback(err);
      callback(null, rows && rows.length ? rows[0] : null);
    }
  );
};

const setOnlineRef = (orderId, ref, callback) => {
  if (!ref) return callback(null);
  db.query("UPDATE orders SET online_ref = ? WHERE id = ?", [String(ref), orderId], callback);
};

module.exports = {
  normName,
  platformLabel,
  matchItems,
  matchToMenu,
  getMappings,
  upsertMapping,
  deleteMapping,
  getMenuForMapping,
  findByRef,
  setOnlineRef,
};
