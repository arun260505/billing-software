const express = require("express");
const router = express.Router();
const printController = require("../controllers/printController");
const authMiddleware = require("../middleware/authMiddleware");
const roleMiddleware = require("../middleware/roleMiddleware");

router.use(authMiddleware);

// The till screens that produce receipts: the cashier prints bills and kitchen
// copies, the waiter's send-to-kitchen prints a KOT on a two-printer setup, and
// an admin can run a test print.
router.post(
    "/",
    roleMiddleware(["cashier", "admin", "waiter"]),
    printController.print
);

// Image (rasterised) bill: same printers/roles as text printing, used so a bill
// prints in the app's own font instead of the printer's built-in one.
router.post(
    "/image",
    roleMiddleware(["cashier", "admin", "waiter"]),
    printController.printImage
);

module.exports = router;
