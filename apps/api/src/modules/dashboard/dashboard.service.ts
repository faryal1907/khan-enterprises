import { ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { UserRole, OrderStatus, BikeStatus, DeliveryStatus, PaymentStatus } from '@khan/prisma';

type DashboardUser = {
  role: UserRole;
  branchId: string | null;
};

type ProfitGroup = {
  key: string;
  type: 'BIKE' | 'PART' | 'OTHER';
  orderId: string | null;
  date: Date;
  description: string;
  revenue: number;
  cost: number;
};

type OrderRef = { id: string; type: 'BIKE' | 'PART'; saleDate: Date | null; createdAt: Date };
type OrderDetail = { customerName: string; status: OrderStatus; item: string };

const roundMoney = (value: number) => Math.round(value * 100) / 100;

@Injectable()
export class DashboardService {
  constructor(private readonly prisma: PrismaService) {}

  async getStats(user: DashboardUser) {
    // Assigned operational users are branch-scoped; unassigned users intentionally
    // operate globally. Admins are always global.
    const branchId = user.role === UserRole.ADMIN ? undefined : user.branchId ?? undefined;
    const branchFilter = branchId ? { branchId } : {};
    const relatedBranchFilter = branchId ? { branchId } : {};

    const [
      branch,
      pendingOffers,
      bikePayments,
      partPayments,
      availablePartsAgg,
      bikeStatusStats,
      orderStatusStats,
      partOrderStatusStats,
      lowStockAlerts,
      pendingDeliveries,
      bikePendingVerifications,
      partPendingVerifications,
    ] = await Promise.all([
      branchId
        ? this.prisma.client.branch.findUnique({
            where: { id: branchId },
            select: { id: true, name: true, city: true },
          })
        : Promise.resolve(null),
      // Offers module removed - always return 0
      Promise.resolve(0),
      this.prisma.client.journalEntryLine.aggregate({
        where: {
          account: { category: 'REVENUE' },
          journalEntry: { status: 'POSTED' },
        },
        _sum: { credit: true, debit: true },
      }),
      this.prisma.client.journalEntryLine.aggregate({
        where: {
          account: { category: 'EXPENSE' },
          journalEntry: { status: 'POSTED' },
        },
        _sum: { debit: true, credit: true },
      }),
      this.prisma.client.partInventory.aggregate({
        where: branchFilter,
        _sum: { quantity: true, reservedQuantity: true },
      }),
      this.prisma.client.bikeUnit.groupBy({
        by: ['status'],
        where: branchFilter,
        _count: { id: true },
      }),
      this.prisma.client.order.groupBy({
        by: ['status'],
        where: branchFilter,
        _count: { id: true },
      }),
      this.prisma.client.partOrder.groupBy({
        by: ['status'],
        where: branchFilter,
        _count: { id: true },
      }),
      this.prisma.client.partInventory.findMany({
        where: branchFilter,
        select: {
          quantity: true,
          reservedQuantity: true,
          reorderLevel: true,
        },
      }).then(inventories => 
        inventories.filter(inv => inv.quantity - inv.reservedQuantity < inv.reorderLevel).length
      ),
      this.prisma.client.deliveryRequest.count({
        where: {
          order: relatedBranchFilter,
          status: {
            in: [
              DeliveryStatus.REQUESTED,
              DeliveryStatus.UNDER_REVIEW,
              DeliveryStatus.APPROVED,
              DeliveryStatus.IN_TRANSIT,
            ],
          },
        },
      }),
      this.prisma.client.paymentTransaction.count({
        where: {
          status: PaymentStatus.VERIFICATION_PENDING,
          order: branchId ? { branchId } : undefined,
        },
      }),
      this.prisma.client.partPaymentTransaction.count({
        where: {
          status: PaymentStatus.VERIFICATION_PENDING,
          partOrder: branchId ? { branchId } : undefined,
        },
      }),
    ]);

    // Extract counts from grouped results
    const bikesSold = bikeStatusStats.find(s => s.status === BikeStatus.SOLD)?._count.id ?? 0;
    const availableBikes = bikeStatusStats.find(s => s.status === BikeStatus.AVAILABLE)?._count.id ?? 0;
    
    const bikeOrdersWaitingPayment = orderStatusStats.find(s => s.status === OrderStatus.PENDING_PAYMENT)?._count.id ?? 0;
    const cancelledBikeOrders = orderStatusStats.find(s => s.status === OrderStatus.CANCELLED)?._count.id ?? 0;
    
    const partOrdersWaitingPayment = partOrderStatusStats.find(s => s.status === OrderStatus.PENDING_PAYMENT)?._count.id ?? 0;
    const cancelledPartOrders = partOrderStatusStats.find(s => s.status === OrderStatus.CANCELLED)?._count.id ?? 0;

    const totalRevenue =
      Number(bikePayments._sum.credit ?? 0) - Number(bikePayments._sum.debit ?? 0);
    const totalExpenses =
      Number(partPayments._sum.debit ?? 0) - Number(partPayments._sum.credit ?? 0);
    const totalProfit = totalRevenue - totalExpenses;
    const availableParts =
      (availablePartsAgg._sum.quantity ?? 0) -
      (availablePartsAgg._sum.reservedQuantity ?? 0);
    const ordersWaitingPayment = bikeOrdersWaitingPayment + partOrdersWaitingPayment;
    const pendingVerifications = bikePendingVerifications + partPendingVerifications;
    const cancelledOrders = cancelledBikeOrders + cancelledPartOrders;
    const commonStats = {
      scope: branch
        ? { type: 'BRANCH' as const, branch }
        : { type: 'GLOBAL' as const, branch: null },
      pendingOffers,
      availableBikes,
      availableParts,
      lowStockAlerts,
      pendingDeliveries,
      ordersWaitingPayment,
      bikeOrdersWaitingPayment,
      partOrdersWaitingPayment,
      pendingVerifications,
      cancelledOrders,
    };

    if (user.role === UserRole.SALES_STAFF) {
      return commonStats;
    }

    return {
      ...commonStats,
      totalRevenue,
      totalExpenses,
      totalProfit,
      bikesSold,
    };
  }

  /**
   * Breaks the dashboard's total profit down by what produced it: one row per
   * order, plus one per expense or other entry. Uses the same journal lines as
   * getStats, so the rows always add up to the total shown on the dashboard.
   */
  async getProfitHistory(
    user: DashboardUser,
    { type, page, limit }: { type?: 'SALES' | 'OTHER'; page: number; limit: number },
  ) {
    // The profit total covers every branch, so its rows would show a
    // branch-scoped manager the other branches' orders.
    if (user.role !== UserRole.ADMIN && user.branchId) {
      throw new ForbiddenException('Profit history is only available to users with access to all branches.');
    }

    const orderDates = { id: true, orderNumber: true, saleDate: true, createdAt: true } as const;
    const [entries, bikeOrders, partOrders] = await Promise.all([
      this.prisma.client.journalEntry.findMany({
        where: {
          status: 'POSTED',
          lines: { some: { account: { category: { in: ['REVENUE', 'EXPENSE'] } } } },
        },
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          date: true,
          description: true,
          sourceRef: true,
          reversesJournalEntryId: true,
          lines: {
            where: { account: { category: { in: ['REVENUE', 'EXPENSE'] } } },
            select: { debit: true, credit: true, account: { select: { category: true } } },
          },
        },
      }),
      this.prisma.client.order.findMany({ select: orderDates }),
      this.prisma.client.partOrder.findMany({ select: orderDates }),
    ]);

    const orders = new Map<string, OrderRef>([
      ...bikeOrders.map((order) => [order.orderNumber, { ...order, type: 'BIKE' as const }] as const),
      ...partOrders.map((order) => [order.orderNumber, { ...order, type: 'PART' as const }] as const),
    ]);
    const entriesById = new Map(entries.map((entry) => [entry.id, entry]));
    const groups = new Map<string, ProfitGroup>();

    for (const entry of entries) {
      // Some reversals have no sourceRef, so follow them back to what they reverse.
      const original = entriesById.get(entry.reversesJournalEntryId ?? '') ?? entry;
      const key = entry.sourceRef ?? original.sourceRef ?? original.id;

      let group = groups.get(key);
      if (!group) {
        const order = orders.get(key);
        group = {
          key,
          type: order?.type ?? 'OTHER',
          orderId: order?.id ?? null,
          date: order ? order.saleDate ?? order.createdAt : original.date,
          description: original.description,
          revenue: 0,
          cost: 0,
        };
        groups.set(key, group);
      }

      for (const line of entry.lines) {
        const net = Number(line.credit) - Number(line.debit);
        if (line.account.category === 'REVENUE') group.revenue += net;
        else group.cost -= net;
      }
    }

    const all = [...groups.values()];
    const sum = (rows: ProfitGroup[]) => {
      const revenue = roundMoney(rows.reduce((total, row) => total + row.revenue, 0));
      const cost = roundMoney(rows.reduce((total, row) => total + row.cost, 0));
      return { revenue, cost, profit: roundMoney(revenue - cost) };
    };
    const sales = all.filter((row) => row.type !== 'OTHER');
    const other = all.filter((row) => row.type === 'OTHER');

    const matching = (type === 'SALES' ? sales : type === 'OTHER' ? other : all).sort(
      (a, b) => b.date.getTime() - a.date.getTime(),
    );
    const rows = matching.slice((page - 1) * limit, page * limit);
    const idsOf = (rowType: ProfitGroup['type']) =>
      rows.filter((row) => row.type === rowType).map((row) => row.orderId as string);

    const [bikeDetails, partDetails] = await Promise.all([
      this.prisma.client.order.findMany({
        where: { id: { in: idsOf('BIKE') } },
        select: {
          id: true,
          customerName: true,
          status: true,
          bike: { select: { chassisNumber: true, model: { select: { brand: true, modelName: true } } } },
        },
      }),
      this.prisma.client.partOrder.findMany({
        where: { id: { in: idsOf('PART') } },
        select: {
          id: true,
          customerName: true,
          status: true,
          quantity: true,
          part: { select: { name: true } },
        },
      }),
    ]);
    const details = new Map<string, OrderDetail>([
      ...bikeDetails.map((order) => [order.id, {
        customerName: order.customerName,
        status: order.status,
        item: `${order.bike.model.brand} ${order.bike.model.modelName} (${order.bike.chassisNumber})`,
      }] as const),
      ...partDetails.map((order) => [order.id, {
        customerName: order.customerName,
        status: order.status,
        item: `${order.part.name} x ${order.quantity}`,
      }] as const),
    ]);

    return {
      totals: { overall: sum(all), sales: sum(sales), other: sum(other) },
      data: rows.map((row) => {
        const detail = details.get(row.orderId ?? '');
        return {
          key: row.key,
          type: row.type,
          orderId: row.orderId,
          orderNumber: row.orderId ? row.key : null,
          date: row.date,
          description: detail?.item ?? row.description,
          customerName: detail?.customerName ?? null,
          status: detail?.status ?? null,
          ...sum([row]),
        };
      }),
      pagination: {
        page,
        limit,
        total: matching.length,
        totalPages: Math.ceil(matching.length / limit),
      },
    };
  }
}
