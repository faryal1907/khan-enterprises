import { api } from "../api-client";
import type { DashboardStats, ProfitHistory } from "../types";

export async function getDashboardStats() {
  const response = await api.get<DashboardStats>("/dashboard/stats");
  return response.data;
}

export async function getProfitHistory(params: {
  type?: "SALES" | "OTHER";
  page: number;
}) {
  const response = await api.get<ProfitHistory>("/dashboard/profit-history", { params });
  return response.data;
}
