import api from "./api";

// Swiggy/Zomato online-order bridge. All endpoints are gated server-side behind
// the per-shop toggles (OFF by default) and refused for a salon.
const onlineOrderService = {
    // Enabling Swiggy/Zomato is the existing Order-types switch (printer settings),
    // not a separate toggle here.

    // Item map: "<platform> printed item name" -> one of this shop's menu items.
    // getMappings returns { mappings, menu }.
    getMappings: (platform) =>
        api.get("/online-orders/mappings", { params: platform ? { platform } : {} }),
    saveMapping: (data) => api.post("/online-orders/mappings", data),
    deleteMapping: (id) => api.delete(`/online-orders/mappings/${id}`),

    // The till posts a captured printout here (Stage 4 wires this to the sidebar).
    ingest: (platform, text) => api.post("/online-orders/ingest", { platform, text }),
};

export default onlineOrderService;
