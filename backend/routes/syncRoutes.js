const express = require("express");
const router = express.Router();
const syncController = require("../controllers/syncController");
const authMiddleware = require("../middleware/authMiddleware");

// Machine-to-machine channel (guarded by x-sync-key inside the controller).
router.post("/push", syncController.push);
router.get("/pull", syncController.pull);

// Read-only report overview for a till to proxy to its cashier (x-sync-key,
// scoped to the restaurant the key belongs to). See cloudReportController.
router.get("/reports", syncController.reports);

// Admin "last synced" badge (staff-authenticated).
router.get("/status", authMiddleware, syncController.status);

module.exports = router;
