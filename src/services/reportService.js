import api from "./api";

const API = "/reports";

export const getDailySales = () => api.get(`${API}/daily-sales`);
export const getMonthlySales = () => api.get(`${API}/monthly-sales`);
export const getPaymentSummary = () => api.get(`${API}/payment-summary`);
export const getTopSellingItems = () => api.get(`${API}/top-selling-items`);
export const getEmployeeSales = () => api.get(`${API}/employee-sales`);
export const getTableSales = () => api.get(`${API}/table-sales`);
export const getReportsOverview = (from, to) =>
    api.get(`${API}/overview`, { params: { from, to } });

// The SAME overview, but read live from the cloud via the till's machine sync
// key — all tills combined and full history, for a cashier on the till. Same
// response shape as getReportsOverview, so the Reports page renders it as-is.
export const getCloudReportsOverview = (from, to) =>
    api.get("/cloud-reports", { params: { from, to } });
