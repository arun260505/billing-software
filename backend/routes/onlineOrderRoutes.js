const express = require("express");
const router = express.Router();

const onlineOrderController = require("../controllers/onlineOrderController");
const authMiddleware = require("../middleware/authMiddleware");
const roleMiddleware = require("../middleware/roleMiddleware");
// Online delivery orders are a restaurant feature; a salon has no kitchen/menu
// flow for them. restaurantOnly refuses the whole group for a salon.
const { restaurantOnly } = require("../middleware/businessTypeMiddleware");

router.use(authMiddleware);
router.use(restaurantOnly);

const admin = roleMiddleware(["admin"]);
// Whoever works the till can turn a captured printout into a bill.
const takers = roleMiddleware(["admin", "cashier", "waiter"]);

// Item mapping is owner setup. (Enabling Swiggy/Zomato itself lives in the
// existing Order-types switch under Printers & Kitchen — not duplicated here.)
router.get("/mappings", admin, onlineOrderController.getMappings);
router.post("/mappings", admin, onlineOrderController.saveMapping);
router.delete("/mappings/:id", admin, onlineOrderController.deleteMapping);

// The till posts a captured Swiggy/Zomato printout here.
router.post("/ingest", takers, onlineOrderController.ingest);

module.exports = router;
