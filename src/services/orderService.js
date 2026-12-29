import api from "./api";

// Full tenant order list (admin Orders page).
export const getOrders = () =>
  api.get("/orders");

export const createOrder = (data) =>
  api.post("/orders", data);

export const getRunningOrders = () =>
  api.get("/orders/running");

export const getTodaysOrderCount = () =>
  api.get("/orders/today-count");

// Returning phone-order customer: last name saved for this phone number.
export const getCustomerByPhone = (phone) =>
  api.get("/orders/customer-by-phone", { params: { phone } });

// Live suggestions while typing a phone number (>= 3 digits).
export const suggestCustomersByPhone = (phone) =>
  api.get("/orders/customer-suggest", { params: { phone } });

export const getOrderDetails = (id) =>
  api.get(`/orders/${id}/items`);

export const getTableItems = (tableId) =>
  api.get(`/orders/table/${tableId}/items`);

// Settle a table. `payments` can be a single method string, or an array of
// { method, amount } for split/multiple payment methods. `finalTotal` is the
// cashier's charged total — including any per-bill charges (packing, AC, …)
// that are not part of the stored order grand_total.
// `charges` are the per-bill charges the cashier selected (packing, delivery…).
// Only name/type/amount travel — the backend resolves them to rupees against
// the real subtotal and stores them on the order, so a charge is never worth
// whatever the screen claims it is.
export const settleTable = (tableId, payments, finalTotal, charges = []) => {
  const body = Array.isArray(payments)
    ? { payments, final_total: finalTotal, charges }
    : { payment_method: payments, charges };
  return api.post(`/orders/table/${tableId}/settle`, body);
};

// Anandhi two-step billing — the PRINT step. Finalise the per-bill charges +
// total and mark the table "Billing" (Billed) WITHOUT taking payment or freeing
// it; returns the authoritative order_number + grand_total to print. Settling is
// the separate settleTable call. `charges` carry only name/type/amount — the
// backend resolves them to rupees itself.
export const billTable = (tableId, charges = []) =>
  api.post(`/orders/table/${tableId}/bill`, { charges });

// ---------------------------------------------------------------------------
// Bills — today's settled bills, so the cashier can correct an item that was
// rung up twice or missed, then reprint.
// ---------------------------------------------------------------------------
export const getTodaysBills = () =>
  api.get("/orders/bills/today");

export const getBill = (orderId) =>
  api.get(`/orders/bills/${orderId}`);

// Add an item to THIS bill (works on a settled or counter bill, unlike
// addBillItem which needs a table with an open order).
export const addItemToOrder = (orderId, menuItemId, quantity = 1) =>
  api.post(`/orders/${orderId}/item`, { menu_item_id: menuItemId, quantity });

// Recompute an edited bill and bring the recorded payment into line.
export const rebillOrder = (orderId, paymentMethod) =>
  api.put(`/orders/${orderId}/rebill`, { payment_method: paymentMethod });

// Store the per-bill charges picked on a counter/takeaway order (a removable
// parcel fee, an opt-in charge) and recompute its grand_total, before payment.
// The backend resolves each charge to rupees itself; only name/type/amount are
// read. Returns the authoritative grand_total to collect.
export const setOrderCharges = (orderId, charges = []) =>
  api.put(`/orders/${orderId}/charges`, { charges });

export const markOrderServed = (id) =>
  api.put(`/orders/${id}/serve`);

export const markTableServed = (tableId) =>
  api.put(`/orders/table/${tableId}/serve`);

export const markItemServed = (itemId) =>
  api.put(`/orders/item/${itemId}/serve`);

export const cancelItem = (itemId) =>
  api.delete(`/orders/item/${itemId}`);

export const setItemQuantity = (itemId, quantity) =>
  api.put(`/orders/item/${itemId}/qty`, { quantity });

// Salon: change the stylist credited with one service line (also after billing).
export const setItemStylist = (itemId, stylistId) =>
  api.put(`/orders/item/${itemId}/stylist`, { stylist_id: stylistId });

export const addBillItem = (tableId, menuItemId, quantity = 1) =>
  api.post(`/orders/table/${tableId}/item`, { menu_item_id: menuItemId, quantity });

export const updateOrder = (id, data) =>
  api.put(`/orders/${id}`, data);

export const cancelOrder = (id) =>
  api.delete(`/orders/${id}`);