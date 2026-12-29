const express = require("express");
const router = express.Router();

const orderController = require("../controllers/orderController");
const authMiddleware = require("../middleware/authMiddleware");
const roleMiddleware = require("../middleware/roleMiddleware");
const { requireApproval } = require("../middleware/approvalMiddleware");
// Table, serve and running-order endpoints belong to the dine-in floor. A salon
// bills at the counter only, so those are refused for it.
const { restaurantOnly } = require("../middleware/businessTypeMiddleware");

router.use(authMiddleware);

const staff = roleMiddleware(["admin", "cashier", "waiter"]);
const takers = roleMiddleware(["cashier", "waiter"]);
// Correcting an already-settled bill touches recorded money, so it stays with
// the cashier who rang it up and the admin above them.
const billing = roleMiddleware(["admin", "cashier"]);

// Reads. NOTE: static/more-specific paths must be registered before "/:id".
router.get("/", staff, orderController.getAllOrders);
router.get("/running", staff, restaurantOnly, orderController.getRunningOrders);
router.get("/table/:tableId/items", staff, restaurantOnly, orderController.getTableActiveItems);
router.put("/table/:tableId/serve", staff, restaurantOnly, orderController.markTableServed);
router.put("/item/:itemId/serve", staff, restaurantOnly, orderController.markItemServed);
router.put("/item/:itemId/qty", staff, orderController.setItemQuantity);   // edit bill quantity
router.put("/item/:itemId/stylist", staff, orderController.setItemStylist);   // salon: change a service's stylist
router.delete("/item/:itemId", staff, requireApproval("cancel_order"), orderController.removeItem);   // cancel one bill item
// Waiter is allowed here only when Admin has turned on "waiter can print bill";
// settleTable enforces that per-restaurant setting before recording anything.
router.post("/table/:tableId/settle", roleMiddleware(["admin", "cashier", "waiter"]), restaurantOnly, orderController.settleTable);
// Anandhi two-step billing — PRINT step: finalise + mark "Billing" (Billed)
// without taking payment. Same permission gate as settle.
router.post("/table/:tableId/bill", roleMiddleware(["admin", "cashier", "waiter"]), restaurantOnly, orderController.billTable);
router.post("/table/:tableId/item", staff, restaurantOnly, orderController.addBillItem);   // add an item to the bill
router.get("/today-count", staff, orderController.getTodaysOrderCount);
// Phone-order recall: the last name used for a phone number (returning customer).
router.get("/customer-by-phone", takers, orderController.getCustomerByPhone);
// Live suggestions as the cashier types a phone number (>= 3 digits).
router.get("/customer-suggest", takers, orderController.suggestCustomersByPhone);

// Bills screen — settled bills that can be corrected and reprinted.
// These sit above "/:id" so "bills" is never read as an order id.
router.get("/bills/today", billing, orderController.getTodaysBills);
router.get("/bills/:id", billing, orderController.getBill);
router.post("/:id/item", billing, orderController.addItemToOrder);   // add to THIS bill
router.put("/:id/rebill", billing, orderController.rebillOrder);     // recompute + sync payment
// Fix the picked per-bill charges onto a counter/takeaway order before payment,
// so a removable auto charge (parcel) or an opt-in chip is actually stored and
// counted, not just added to the amount collected.
router.put("/:id/charges", billing, orderController.setOrderCharges);

router.get("/:id/items", staff, orderController.getOrderDetails);
router.get("/:id", staff, orderController.getOrderById);

// Waiter marks a served order (before the generic /:id routes).
router.put("/:id/serve", roleMiddleware(["admin", "waiter", "cashier"]), restaurantOnly, orderController.markServed);

// Writes.
router.post("/", takers, requireApproval("discount", (req) => Number(req.body.discount) > 0), orderController.createOrder);
router.put("/:id", takers, requireApproval("discount", (req) => Number(req.body.discount) > 0), orderController.updateOrder);
router.delete("/:id", staff, requireApproval("cancel_order"), orderController.cancelOrder);   // soft cancel

module.exports = router;
