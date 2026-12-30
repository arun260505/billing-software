import React from "react";
import { FaMotorcycle } from "react-icons/fa";
import "../../styles/Admin/OnlineOrders.css";

const money = (v) => `₹${Number(v || 0).toLocaleString("en-IN")}`;

// The delivery/online channels this section can show, in display order. `key`
// matches orders.source (and the printer_settings.order_channels CSV token,
// lower-cased). Phone is the shop's delivery channel — labelled "Delivery" for
// Anandhi-style shops, "Phone" elsewhere.
const CHANNELS = [
  { key: "swiggy", token: "swiggy", label: "Swiggy", color: "#FC8019" },
  { key: "zomato", token: "zomato", label: "Zomato", color: "#E23744" },
  { key: "ownly", token: "ownly", label: "Ownly", color: "#16A34A" },
  { key: "phone", token: "phone", label: "Phone", color: "#2563EB" }
];

// Owner Dashboard "delivery section": one row per enabled online/delivery
// channel with today's order count + money. Rendered only when the shop has an
// online platform enabled (the parent gates on `onlineEnabled`).
function OnlineOrders({
  rows = [],
  orderChannels = "",
  isAnandhi = false,
  hideValues = false,
  loading = false
}) {

  // Fold the backend rows (source -> {orders, sales}) into a lookup. source is
  // stored capitalised ("Swiggy"); match case-insensitively.
  const bySource = {};
  (rows || []).forEach((r) => {
    bySource[String(r.source || "").toLowerCase()] = {
      orders: Number(r.orders || 0),
      sales: Number(r.sales || 0)
    };
  });

  const enabled = String(orderChannels || "").toLowerCase();

  const shown = CHANNELS
    .filter((c) => enabled.split(",").map((s) => s.trim()).includes(c.token))
    .map((c) => ({
      ...c,
      label: c.key === "phone" ? (isAnandhi ? "Delivery" : "Phone") : c.label,
      orders: bySource[c.key]?.orders || 0,
      sales: bySource[c.key]?.sales || 0
    }));

  const totalOrders = shown.reduce((n, c) => n + c.orders, 0);
  const totalSales = shown.reduce((n, c) => n + c.sales, 0);

  const maskMoney = (v) => (hideValues ? "₹••••" : money(v));
  const maskCount = (v) => (hideValues ? "••" : v);

  return (
    <div className="ad-card ad-online">
      <div className="ad-card-head">
        <h3>Online &amp; Delivery Orders</h3>
        <span className="ad-card-sub">Today&rsquo;s orders by channel</span>
      </div>

      {loading ? (
        <div className="ad-skel-lines">
          <span className="ad-skel ad-skel-line" />
          <span className="ad-skel ad-skel-line" />
          <span className="ad-skel ad-skel-line" />
        </div>
      ) : shown.length === 0 ? (
        <div className="ad-state">
          <div className="ad-state-icon"><FaMotorcycle /></div>
          <p>No online or delivery channels enabled.</p>
        </div>
      ) : (
        <>
          <div className="ad-online-list">
            {shown.map((c) => (
              <div className="ad-online-row" key={c.key}>
                <span className="ad-dot" style={{ background: c.color }} />
                <span className="ad-online-label">{c.label}</span>
                <span className="ad-online-count">
                  {maskCount(c.orders)}
                  <small>{c.orders === 1 ? " order" : " orders"}</small>
                </span>
                <span className="ad-online-amt">{maskMoney(c.sales)}</span>
              </div>
            ))}
          </div>

          <div className="ad-online-total">
            <span className="ad-online-label">Total</span>
            <span className="ad-online-count">
              {maskCount(totalOrders)}
              <small>{totalOrders === 1 ? " order" : " orders"}</small>
            </span>
            <span className="ad-online-amt">{maskMoney(totalSales)}</span>
          </div>
        </>
      )}
    </div>
  );
}

export default OnlineOrders;
