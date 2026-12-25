"use client";

import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import Link from "next/link";
import { isAxiosError } from "axios";
import { ArrowLeft } from "lucide-react";
import { SummaryCard } from "@/components/summary-card";
import { getProfitHistory } from "@/lib/api/dashboard";
import { theme } from "@/lib/colors";
import type { ProfitHistory, ProfitHistoryRow } from "@/lib/types";

type Filter = "ALL" | "SALES" | "OTHER";

const FILTERS: { value: Filter; label: string }[] = [
  { value: "ALL", label: "All" },
  { value: "SALES", label: "Sales" },
  { value: "OTHER", label: "Expenses & other" },
];

const HEADERS = ["Date", "Source", "Details", "Customer", "Revenue", "Cost", "Profit"];
const POSITIVE = "#15803d";

function formatMoney(value: number) {
  return `${value < 0 ? "-" : ""}Rs ${Math.abs(value).toLocaleString()}`;
}

function profitColor(value: number) {
  if (value === 0) return theme.text.secondary;
  return value > 0 ? POSITIVE : theme.accents.error;
}

export default function ProfitHistoryPage() {
  const [filter, setFilter] = useState<Filter>("ALL");
  const [page, setPage] = useState(1);
  const [history, setHistory] = useState<ProfitHistory | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const fetchHistory = useCallback(
    async (isCurrent: () => boolean = () => true) => {
      setLoading(true);
      setError("");
      try {
        const result = await getProfitHistory({
          type: filter === "ALL" ? undefined : filter,
          page,
        });
        if (isCurrent()) setHistory(result);
      } catch (requestError) {
        if (isCurrent()) {
          const message = isAxiosError(requestError) && requestError.response?.data?.message;
          setError(message || "Failed to load profit history.");
        }
      } finally {
        if (isCurrent()) setLoading(false);
      }
    },
    [filter, page],
  );

  useEffect(() => {
    let current = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    fetchHistory(() => current);
    return () => {
      current = false;
    };
  }, [fetchHistory]);

  const totals = history?.totals;
  const totalPages = history?.pagination.totalPages ?? 0;

  return (
    <div className="px-4 py-6 md:p-8">
      <div className="max-w-7xl mx-auto">
        <Link
          href="/"
          className="inline-flex items-center gap-2 text-sm mb-4 hover:underline"
          style={{ color: theme.text.secondary }}
        >
          <ArrowLeft size={16} /> Dashboard
        </Link>
        <h1 className="text-2xl md:text-3xl font-bold" style={{ color: theme.text.primary }}>
          Profit History
        </h1>
        <p className="text-sm mt-1 mb-6" style={{ color: theme.text.secondary }}>
          Every sale, expense and other entry that makes up your total profit.
        </p>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
          <SummaryCard
            label="Profit from sales"
            value={totals ? formatMoney(totals.sales.profit) : "—"}
          />
          <SummaryCard
            label="Expenses & other"
            value={totals ? formatMoney(totals.other.profit) : "—"}
          />
          <SummaryCard
            label="Total profit"
            value={totals ? formatMoney(totals.overall.profit) : "—"}
            color={totals ? profitColor(totals.overall.profit) : undefined}
          />
        </div>

        <div className="flex flex-wrap gap-2 mb-4">
          {FILTERS.map(({ value, label }) => {
            const active = filter === value;
            return (
              <button
                key={value}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  setFilter(value);
                  setPage(1);
                }}
                className="px-4 py-2 rounded text-sm font-medium"
                style={{
                  backgroundColor: active ? theme.accents.primary : theme.backgrounds.primary,
                  color: active ? theme.text.inverse : theme.text.secondary,
                  border: `1px solid ${active ? theme.accents.primary : theme.borders.medium}`,
                }}
              >
                {label}
              </button>
            );
          })}
        </div>

        <div
          className="rounded-lg overflow-x-auto"
          style={{
            backgroundColor: theme.backgrounds.primary,
            border: `1px solid ${theme.borders.light}`,
          }}
        >
          <table className="w-full text-sm">
            <thead style={{ backgroundColor: theme.backgrounds.tertiary }}>
              <tr>
                {HEADERS.map((header, index) => (
                  <th
                    key={header}
                    className={`px-3 py-3 text-xs font-medium uppercase tracking-wider ${index > 3 ? "text-right" : "text-left"}`}
                    style={{ color: theme.text.secondary }}
                  >
                    {header}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <MessageRow>Loading profit history...</MessageRow>
              ) : error ? (
                <MessageRow>
                  <p>{error}</p>
                  <button type="button" onClick={() => fetchHistory()} className="mt-2 underline">
                    Retry
                  </button>
                </MessageRow>
              ) : !history?.data.length ? (
                <MessageRow>Nothing recorded yet.</MessageRow>
              ) : (
                history.data.map((row) => <HistoryRow key={row.key} row={row} />)
              )}
            </tbody>
          </table>
        </div>

        {!error && totalPages > 1 && (
          <div
            className="flex items-center justify-between mt-4 text-sm"
            style={{ color: theme.text.secondary }}
          >
            <span>
              Page {page} of {totalPages}
            </span>
            <div className="flex gap-2">
              <PageButton disabled={loading || page <= 1} onClick={() => setPage(page - 1)}>
                Previous
              </PageButton>
              <PageButton disabled={loading || page >= totalPages} onClick={() => setPage(page + 1)}>
                Next
              </PageButton>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function HistoryRow({ row }: { row: ProfitHistoryRow }) {
  const cell = "px-3 py-3";
  const isSale = row.type !== "OTHER";

  return (
    <tr style={{ borderTop: `1px solid ${theme.borders.light}`, color: theme.text.primary }}>
      <td className={`${cell} whitespace-nowrap`}>{new Date(row.date).toLocaleDateString()}</td>
      <td className={`${cell} whitespace-nowrap`}>
        {isSale ? (
          <Link
            href={`/${row.type === "PART" ? "part-orders" : "orders"}/${row.orderId}`}
            className="font-medium hover:underline"
            style={{ color: theme.accents.primary }}
          >
            {row.orderNumber}
          </Link>
        ) : row.revenue > 0 ? (
          "Other income"
        ) : (
          "Expense"
        )}
        {row.status === "CANCELLED" && (
          <span className="block text-xs" style={{ color: theme.accents.error }}>
            Cancelled
          </span>
        )}
      </td>
      <td className={`${cell} min-w-40`}>{row.description}</td>
      <td className={cell}>{row.customerName ?? "-"}</td>
      <td className={`${cell} text-right whitespace-nowrap`}>{formatMoney(row.revenue)}</td>
      <td className={`${cell} text-right whitespace-nowrap`}>
        {isSale && row.revenue > 0 && row.cost === 0 ? (
          <span
            title="No cost has been recorded for this sale, so its full price counts as profit."
            style={{ color: theme.text.secondary }}
          >
            Not recorded
          </span>
        ) : (
          formatMoney(row.cost)
        )}
      </td>
      <td
        className={`${cell} text-right whitespace-nowrap font-semibold`}
        style={{ color: profitColor(row.profit) }}
      >
        {formatMoney(row.profit)}
      </td>
    </tr>
  );
}

function MessageRow({ children }: { children: ReactNode }) {
  return (
    <tr>
      <td
        colSpan={HEADERS.length}
        className="px-4 py-8 text-center"
        style={{ color: theme.text.secondary }}
      >
        {children}
      </td>
    </tr>
  );
}

function PageButton({
  disabled,
  onClick,
  children,
}: {
  disabled: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="px-3 py-1.5 rounded disabled:opacity-50"
      style={{ border: `1px solid ${theme.borders.medium}` }}
    >
      {children}
    </button>
  );
}
