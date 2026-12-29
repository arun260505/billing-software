import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { parseOnlineOrder } = require("../utils/onlineOrderParser.js");

// Real Zomato partner printout (captured 2026-12-29 from Anandhi Bhavan,
// Save-as-PDF -> text). This is our ground truth for the Zomato layout.
const ZOMATO_REAL = `Zomato order:
9006 551600
Anandhi Bhavan
Kanchipuram District
FSSAI Lic. No.
12422008002827
29th Dec 2026 at 10:34 AM
PAID
Delivery by Zomato
Name: User
Address: MAMBAKKAM, CHENNAI,
TAMIL NADU, INDIA (3 KMS, 10
MINS AWAY)
OTP: 7793
Summary
Mini Idly
1 x 130 ₹130
Idly (2 Pcs)
1 x 80 ₹80
Taxes ₹0
Discount -₹100
Total ₹110
Send cutlery
This is not a tax invoice.
Zomato FSSAI Lic. No.
10019064001810
Zomato delivery partner will scan to
pickup the order`;

test("parses the real Zomato printout", () => {
  const r = parseOnlineOrder(ZOMATO_REAL);
  assert.equal(r.platform, "zomato");
  assert.equal(r.externalNumber, "9006551600");
  assert.equal(r.otp, "7793");
  assert.equal(r.customerName, "User");
  assert.match(r.address, /MAMBAKKAM/);

  assert.equal(r.items.length, 2, "should read exactly 2 items");
  assert.deepEqual(r.items[0], { name: "Mini Idly", qty: 1, price: 130, lineTotal: 130 });
  assert.deepEqual(r.items[1], { name: "Idly (2 Pcs)", qty: 1, price: 80, lineTotal: 80 });

  assert.equal(r.taxes, 0);
  assert.equal(r.discount, 100);
  assert.equal(r.total, 110);
  assert.equal(r.paid, true);
  assert.equal(r.ok, true);
  // 130 + 80 + 0 - 100 = 110 -> matches, so no math warning
  assert.ok(!r.warnings.some((w) => /doesn't match/.test(w)), "totals should reconcile");
});

// A synthetic multi-qty case to check qty*price and the x/×/X variants.
const SWIGGY_LIKE = `Swiggy order
Order ID: 123456789
Name: Ramesh
Address: T Nagar, Chennai
Summary
Masala Dosa
2 x 90 ₹180
Filter Coffee
3 X 40 ₹120
Taxes ₹15
Total ₹315`;

test("parses a Swiggy-like printout (pattern-based, pending real sample)", () => {
  const r = parseOnlineOrder(SWIGGY_LIKE);
  assert.equal(r.platform, "swiggy");
  assert.equal(r.externalNumber, "123456789");
  assert.equal(r.items.length, 2);
  assert.deepEqual(r.items[0], { name: "Masala Dosa", qty: 2, price: 90, lineTotal: 180 });
  assert.deepEqual(r.items[1], { name: "Filter Coffee", qty: 3, price: 40, lineTotal: 120 });
  assert.equal(r.total, 315);
});

test("is defensive: never throws, flags empty input", () => {
  const r = parseOnlineOrder("");
  assert.equal(r.ok, false);
  assert.ok(r.warnings.length > 0);
});
