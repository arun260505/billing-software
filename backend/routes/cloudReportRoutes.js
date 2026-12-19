const express = require("express");
const router = express.Router();
const authMiddleware = require("../middleware/authMiddleware");
const cloudReportController = require("../controllers/cloudReportController");

// Any signed-in staff member (cashier / receptionist included) may open the
// shop's cloud reports from the till. The cloud scopes the data to this shop by
// the till's machine sync key, so no owner login and no role change is needed.
router.use(authMiddleware);
router.get("/", cloudReportController.overview);

module.exports = router;
