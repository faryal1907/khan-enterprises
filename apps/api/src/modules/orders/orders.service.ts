import { Injectable, NotFoundException, BadRequestException, ForbiddenException } from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";
import { QueryOrdersDto } from "./dto/query-orders.dto";
import { UpdateOrderStatusDto } from "./dto/update-order-status.dto";
import { CancelOrderDto } from "./dto/cancel-order.dto";
import { CompleteOrderDetailsDto } from "./dto/complete-order-details.dto";
import { RecordPaymentDto } from "./dto/record-payment.dto";
import { CreateManualOrderDto, OrderType } from "./dto/create-manual-order.dto";
import { CreateCustomerOrderDto } from "./dto/create-customer-order.dto";
import { UploadPaymentProofDto } from "./dto/upload-payment-proof.dto";
import { VerifyPaymentDto } from "./dto/verify-payment.dto";
import { RevenueQueryDto, RevenueDuration } from "./dto/revenue-query.dto";
import { OrderStatus, BikeStatus, PaymentStatus, AuditAction, PaymentState, JournalStatus, AccountSubtype } from "@khan/prisma";
import { OrderAlertsService } from "../order-alerts/order-alerts.service";
import { AlertType } from "../order-alerts/dto/get-alerts.dto";
import { generateSequentialOrderNumber } from "../../common/utils";
import { buildDateRange, paidAtSale, saleDateInRange } from "../../common/sale-date";

@Injectable()
export class OrdersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly orderAlertsService: OrderAlertsService,
  ) { }

  private isAssignedBranchUser(user?: any) {
    return user?.role !== "ADMIN" && user?.role !== "CUSTOMER" && Boolean(user?.branchId);
  }

  private applyBranchScope(where: any, user?: any) {
    if (this.isAssignedBranchUser(user)) {
      where.branchId = user.branchId;
    }
  }

  private assertOrderAccess(order: { branchId: string; customerId?: string | null; customerPhone?: string | null }, user?: any) {
    if (user?.role === "CUSTOMER") {
      // Primary check: customerId is set and matches — grant access immediately.
      if (order.customerId === user.id) {
        // ownership confirmed, skip phone check
      } else if (order.customerId === null && user.phoneNumber && order.customerPhone === user.phoneNumber) {
        // Legacy fallback: row pre-dates the customerId migration, match by phone instead.
      } else {
        throw new NotFoundException("Order not found");
      }
    }

    if (this.isAssignedBranchUser(user) && order.branchId !== user.branchId) {

      throw new NotFoundException("Order not found");
    }
  }

  private applyCustomerScope(where: any, user?: any, isCustomerView?: boolean) {
    // Only scope to a specific customer when the caller is actually a CUSTOMER.
    // isCustomerView is a hint from the frontend but must never override the role check —
    // a non-CUSTOMER user (admin, staff) passing isCustomerView:true must still see all orders.
    if (user?.role !== "CUSTOMER" || !user.id) {
      return;
    }

    // Match orders explicitly linked to this user OR legacy orders (customerId not yet set)
    // that were placed with the customer's phone number.
    // Written into AND so it composes safely with any existing OR (e.g. search).
    const ownershipClause = {
      OR: [
        { customerId: user.id },
        ...(user.phoneNumber
          ? [{ customerId: null, customerPhone: user.phoneNumber }]
          : []),
      ],
    };
    where.AND = [...(where.AND ?? []), ownershipClause];
  }


  /**
   * Paginated, filtered by status/branchId/date range. Include bike, offer, branch, processedBy
   * For CUSTOMER role or customer view: filters by the logged-in user id
   * Supports isCompleted filter: true=DELIVERED/CANCELLED, false=active orders
   */
  async getOrders(query: QueryOrdersDto, user?: any) {
    const where: any = {};

    if (query.status) {
      where.status = query.status;
    } else if (query.isCompleted !== undefined) {
      if (query.isCompleted) {
        where.status = { in: [OrderStatus.DELIVERED, OrderStatus.CANCELLED] };
      } else {
        where.status = { in: [OrderStatus.PENDING_PAYMENT, OrderStatus.PAID, OrderStatus.CONFIRMED, OrderStatus.READY_FOR_DELIVERY] };
      }
    }

    if (query.branchId) {
      where.branchId = query.branchId;
    }

    this.applyBranchScope(where, user);



    if (query.orderType) {
      where.orderType = query.orderType;
    }

    if (query.pickupType) {
      where.pickupType = query.pickupType;
    }

    const dateRange = buildDateRange(query.dateFrom, query.dateTo);
    if (dateRange) {
      where.AND = [...(where.AND ?? []), saleDateInRange(dateRange)];
    }

    if (query.search) {
      where.OR = [
        { orderNumber: { contains: query.search, mode: "insensitive" } },
        { customerName: { contains: query.search, mode: "insensitive" } },
        { customerPhone: { contains: query.search, mode: "insensitive" } },
        { bike: { is: { chassisNumber: { contains: query.search, mode: "insensitive" } } } },
        { bike: { is: { engineNumber: { contains: query.search, mode: "insensitive" } } } },
      ];
    }

    this.applyCustomerScope(where, user, query.isCustomerView);

    const page = query.page || 1;
    const limit = query.limit || 20;
    const skip = (page - 1) * limit;

    const [orders, total] = await Promise.all([
      this.prisma.client.order.findMany({
        where,
        skip,
        take: limit,
        include: {
          bike: {
            select: {
              id: true,
              chassisNumber: true,
              engineNumber: true,
              actualSalePrice: true,
              model: {
                select: {
                  brand: true,
                  modelName: true,
                },
              },
              branch: {
                select: {
                  id: true,
                  name: true,
                },
              },
            },
          },
          branch: true,
          processedBy: {
            select: {
              id: true,
              fullName: true,
              email: true,
            },
          },
          transactions: {
            include: {
              processedBy: {
                select: {
                  id: true,
                  fullName: true,
                  email: true,
                },
              },
            },
          },
          delivery: true,
        },
        orderBy: { createdAt: "desc" },
      }),
      this.prisma.client.order.count({ where }),
    ]);

    return {
      orders,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Full detail: bike + model, offer, branch, transactions, delivery, documents
   */
  async getOrderById(id: string, user?: any) {
    const order = await this.prisma.client.order.findUnique({
      where: { id },
      include: {
        bike: {
          include: {
            model: true,
            branch: true,
          },
        },
        branch: true,
        transactions: {
          include: {
            processedBy: {
              select: {
                id: true,
                fullName: true,
                email: true,
              },
            },
          },
        },
        delivery: true,
        processedBy: {
          select: {
            id: true,
            fullName: true,
            email: true,
          },
        },
      },
    });

    if (!order) {
      throw new NotFoundException(`Order with ID ${id} not found`);
    }

    this.assertOrderAccess(order, user);

    return order;
  }

  /**
   * Create an online order directly by a customer.
   * - Online price = basePrice * (1 - discount)
   * - Advance payment = initialPaymentAmount (must be >= 50% of online price)
   * - Remaining balance becomes a receivable; order is confirmed once admin verifies proof.
   */
  async createCustomerOrder(dto: CreateCustomerOrderDto, user: any) {
    const isCash = dto.paymentMethod === "CASH";

    // Generate order number outside the transaction to avoid timeout
    const { orderNumber, sequence } = await generateSequentialOrderNumber("ORD", this.prisma);

    const result = await this.prisma.client.$transaction(async (tx) => {
      const bike = await tx.bikeUnit.findUnique({
        where: { id: dto.bikeId },
        include: { model: true, branch: true },
      });

      if (!bike) throw new NotFoundException(`Bike not found`);
      if (bike.status !== BikeStatus.AVAILABLE) throw new BadRequestException(`Bike is not available for sale`);

      const globalDiscountSetting = await tx.systemSetting.findUnique({ where: { key: "GLOBAL_BIKE_DISCOUNT" } });
      const globalDiscount = globalDiscountSetting?.value ? parseFloat(globalDiscountSetting.value) : 0;
      const individualDiscount = bike.onlineDiscountPercent ? Number(bike.onlineDiscountPercent) : 0;
      const effectiveDiscount = globalDiscount + individualDiscount;

      const basePrice = Number(bike.model.basePrice);
      const salePrice = basePrice * (1 - effectiveDiscount / 100);
      const discountAmount = basePrice - salePrice;

      // For online (non-cash) orders: customer pays an advance
      let advanceAmount: number;
      if (isCash) {
        advanceAmount = salePrice; // cash = full amount at store
      } else {
        if (!dto.paymentProofUrl) {
          throw new BadRequestException(`Payment proof URL is required for online orders`);
        }
        advanceAmount = dto.initialPaymentAmount ?? salePrice;
        if (advanceAmount > salePrice) {
          advanceAmount = salePrice; // cap at full price
        }
      }

      const balanceDue = salePrice - advanceAmount;
      const paymentState = balanceDue <= 0 ? PaymentState.PAID : PaymentState.PARTIAL;

      // Set expiry: 1 day for cash, no expiry for online
      let expiresAt: Date | null = null;
      let reservationExpiry: Date | null = null;
      if (isCash) {
        expiresAt = new Date();
        expiresAt.setDate(expiresAt.getDate() + 1);
        reservationExpiry = expiresAt;
      }

      const order = await tx.order.create({
        data: {
          orderNumber,
          bikeId: bike.id,
          branchId: bike.branchId,
          customerName: dto.customerName,
          customerPhone: dto.customerPhone,
          customerCNIC: dto.customerCNIC || null,
          customerAddress: dto.customerAddress || null,
          paymentMethod: dto.paymentMethod,
          paymentAccountId: dto.paymentMethod !== 'CASH' ? (dto.paymentAccountId || null) : null,
          status: OrderStatus.PENDING_PAYMENT,
          expiresAt,
          reservationExpiry,
          isOnlineOrder: !isCash,
          appliedDiscount: discountAmount,
          orderType: isCash ? "ONSITE" : "ONLINE",
          pickupType: isCash ? "ONSITE_PICKUP" : "DELIVERY",
          customerId: user.id,
          totalAmount: salePrice,
          paidAmount: isCash ? 0 : advanceAmount,   // cash: 0 until store visit; online: advance recorded immediately
          balanceDue: isCash ? salePrice : balanceDue,
          isInstallmentPlan: balanceDue > 0,
          paymentState: isCash ? PaymentState.DUE : paymentState,
          saleDate: dto.saleDate || new Date(),
        },
      });

      await tx.bikeUnit.update({
        where: { id: bike.id },
        data: {
          status: BikeStatus.RESERVED,
          soldAt: null,
          reservedUntil: expiresAt,
          actualSalePrice: salePrice,
        },
      });

      // Create the advance payment transaction (VERIFICATION_PENDING for online, PENDING for cash)
      const transaction = await tx.paymentTransaction.create({
        data: {
          orderId: order.id,
          amount: isCash ? salePrice : advanceAmount,
          method: dto.paymentMethod,
          status: !isCash ? PaymentStatus.VERIFICATION_PENDING : PaymentStatus.PENDING,
          paymentProofUrl: dto.paymentProofUrl || null,
          processedById: user.id,
          originalAmount: isCash ? salePrice : advanceAmount,
          transactionDate: dto.saleDate || new Date(),
        },
      });

      // Revenue recognition journal entry (full sale price → AR)
      const arAcc = await tx.account.findFirst({ where: { subtype: AccountSubtype.AR } });
      const revAcc = await tx.account.findFirst({ where: { subtype: AccountSubtype.REVENUE } });

      if (arAcc && revAcc) {
        await tx.journalEntry.create({
          data: {
            entryNo: `JV-SALE-${orderNumber}`,
            description: `Sale registered for ${orderNumber}`,
            sourceRef: orderNumber,
            status: JournalStatus.POSTED,
            lines: {
              create: [
                { accountId: arAcc.id, debit: salePrice, credit: 0 },
                { accountId: revAcc.id, debit: 0, credit: salePrice },
              ]
            }
          }
        });
      }

      const cogsAcc = await tx.account.findUnique({ where: { code: '5001' } });
      const inventoryAcc = await tx.account.findUnique({ where: { code: '1003' } });
      const costOfGoods = Number(bike.purchaseCost || 0);

      if (cogsAcc && inventoryAcc && costOfGoods > 0) {
        await tx.journalEntry.create({
          data: {
            entryNo: `JV-COGS-${orderNumber}`,
            description: `Cost of Goods Sold for ${orderNumber}`,
            sourceRef: orderNumber,
            status: JournalStatus.POSTED,
            lines: {
              create: [
                { accountId: cogsAcc.id, debit: costOfGoods, credit: 0 },
                { accountId: inventoryAcc.id, debit: 0, credit: costOfGoods },
              ]
            }
          }
        });
      }

      await tx.auditLog.create({
        data: {
          userId: user.id, userRole: user.role, action: AuditAction.CREATE,
          entityType: "ORDER", entityId: order.id,
          newValue: { ...dto, finalSalePrice: salePrice, discountApplied: discountAmount, advanceAmount, orderNumber },
        },
      });

      return tx.order.findUnique({
        where: { id: order.id },
        include: { bike: { include: { model: true, branch: true } }, branch: true, transactions: {
          include: {
            processedBy: {
              select: {
                id: true,
                fullName: true,
                email: true,
              },
            },
          },
        } },
      });
    });

    // Save sequence number after successful transaction
    const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    const sequenceKey = `ORDER_SEQUENCE_${dateStr}`;
    await this.prisma.client.systemSetting.upsert({
      where: { key: sequenceKey },
      create: {
        key: sequenceKey,
        value: sequence.toString()
      },
      update: {
        value: sequence.toString()
      }
    });

    await this.orderAlertsService.createAlertsForOrder(result!.id, isCash ? AlertType.NEW_ORDER : AlertType.PAYMENT_PENDING);

    return result;
  }

  /**
   * Used for invoice/customer-facing lookup
   * For CUSTOMER role: verifies order belongs to customer
   */
  async getOrderByNumber(orderNumber: string, user?: any) {
    const order = await this.prisma.client.order.findUnique({
      where: { orderNumber },
      include: {
        bike: {
          include: {
            model: true,
            branch: true,
          },
        },
        branch: true,
        transactions: {
          include: {
            processedBy: {
              select: {
                id: true,
                fullName: true,
                email: true,
              },
            },
          },
        },
        delivery: true,
        documents: true,
        processedBy: {
          select: {
            id: true,
            fullName: true,
            email: true,
          },
        },
      },
    });

    if (!order) {
      throw new NotFoundException(`Order with number ${orderNumber} not found`);
    }

    // assertOrderAccess handles both the customerId match and the legacy phone
    // fallback (customerId IS NULL) in one place — no need to duplicate here.
    this.assertOrderAccess(order, user);

    return order;
  }

  /**
   * Complete missing details of an order
   * Customer info can be updated at any order status
   */
  async completeOrderDetails(id: string, dto: CompleteOrderDetailsDto, user: any) {
    const order = await this.getOrderById(id, user);

    // Ownership was already verified by getOrderById → assertOrderAccess above.
    // No need to re-check here.

    const updateData: any = {};
    if (dto.customerName !== undefined) updateData.customerName = dto.customerName;
    if (dto.customerPhone !== undefined) updateData.customerPhone = dto.customerPhone;
    if (dto.customerCNIC !== undefined) updateData.customerCNIC = dto.customerCNIC;
    if (dto.customerAddress !== undefined) updateData.customerAddress = dto.customerAddress;

    if (dto.saleDate !== undefined && user?.role === "CUSTOMER") {
      throw new ForbiddenException("Only staff can change the sale date");
    }

    return this.prisma.client.$transaction(async (tx) => {
      if (dto.saleDate) {
        updateData.saleDate = dto.saleDate;
        await tx.paymentTransaction.updateMany({
          where: { orderId: id, ...paidAtSale(order) },
          data: { transactionDate: dto.saleDate },
        });
        await tx.auditLog.create({
          data: {
            userId: user.id,
            userRole: user.role,
            action: AuditAction.UPDATE,
            entityType: "ORDER",
            entityId: id,
            oldValue: { saleDate: order.saleDate?.toISOString() ?? null },
            newValue: { saleDate: dto.saleDate.toISOString(), orderNumber: order.orderNumber },
          },
        });
      }

      return tx.order.update({
        where: { id },
        data: {
          ...updateData,
          // Only update processedById if the action is taken by a staff member
          ...(user?.role !== "CUSTOMER" && { processedById: user.id }),
        },
        include: {
          bike: {
            include: {
              model: true,
              branch: true,
            },
          },
          branch: true,
          processedBy: {
            select: {
              id: true,
              fullName: true,
              email: true,
            },
          },
        },
      });
    });
  }

  /**
   * Advance order through valid state transitions only
   * Applies inventory side effects: DELIVERED → bike SOLD, CANCELLED → bike AVAILABLE
   */
  async updateOrderStatus(id: string, dto: UpdateOrderStatusDto, user: any) {
    const order = await this.getOrderById(id, user);

    const validTransitions: Record<OrderStatus, OrderStatus[]> = {
      [OrderStatus.PENDING_PAYMENT]: [OrderStatus.PAID, OrderStatus.CANCELLED],
      [OrderStatus.PAID]: [OrderStatus.CONFIRMED, OrderStatus.CANCELLED],
      [OrderStatus.CONFIRMED]: [OrderStatus.READY_FOR_DELIVERY, OrderStatus.CANCELLED],
      [OrderStatus.READY_FOR_DELIVERY]: [OrderStatus.DELIVERED, OrderStatus.CANCELLED],
      [OrderStatus.DELIVERED]: [],
      [OrderStatus.CANCELLED]: [],
    };

    const currentStatus = order.status as OrderStatus;
    const newStatus = dto.status;

    if (!validTransitions[currentStatus].includes(newStatus)) {
      throw new BadRequestException(
        `Invalid status transition from ${currentStatus} to ${newStatus}`
      );
    }

    const updatedOrder = await this.prisma.client.$transaction(async (tx) => {
      const updatedOrder = await tx.order.update({
        where: { id },
        data: {
          status: newStatus,
          processedById: user.id,
        },
        include: {
          bike: {
            include: {
              model: true,
              branch: true,
            },
          },
          branch: true,
          processedBy: {
            select: {
              id: true,
              fullName: true,
              email: true,
            },
          },
        },
      });

      // Update payment transaction status when order is paid or beyond
      if (newStatus === OrderStatus.PAID || newStatus === OrderStatus.CONFIRMED || newStatus === OrderStatus.READY_FOR_DELIVERY || newStatus === OrderStatus.DELIVERED) {
        await tx.paymentTransaction.updateMany({
          where: {
            orderId: id,
            status: { in: [PaymentStatus.PENDING, PaymentStatus.VERIFICATION_PENDING] }
          },
          data: {
            status: PaymentStatus.SUCCESS,
            verifiedAt: new Date(),
            verifiedById: user.id,
          },
        });
      }

      // Side effects: keep bike status in sync with order lifecycle
      if (newStatus === OrderStatus.DELIVERED && order.bike.status !== BikeStatus.SOLD) {
        await tx.bikeUnit.update({
          where: { id: order.bikeId },
          data: {
            status: BikeStatus.SOLD,
            soldAt: new Date(),
            reservedUntil: null,
          },
        });
      }

      if (newStatus === OrderStatus.CANCELLED) {
        await tx.bikeUnit.update({
          where: { id: order.bikeId },
          data: {
            status: BikeStatus.AVAILABLE,
            reservedUntil: null,
            soldAt: null,
          },
        });
      }

      // Create audit log entry for status change
      await tx.auditLog.create({
        data: {
          userId: user.id,
          userRole: user.role,
          action: AuditAction.UPDATE,
          entityType: "ORDER",
          entityId: id,
          oldValue: { status: currentStatus },
          newValue: { status: newStatus, orderNumber: order.orderNumber },
        },
      });

      return updatedOrder;
    });

    // AFTER transaction commits, send customer notification
    if (order.customerId && currentStatus !== newStatus) {
      let alertType = AlertType.ORDER_STATUS_UPDATED;
      
      if (newStatus === OrderStatus.CANCELLED) {
        alertType = AlertType.ORDER_CANCELLED;
      } else if (newStatus === OrderStatus.DELIVERED) {
        alertType = AlertType.ORDER_DELIVERED;
      }

      await this.orderAlertsService.createCustomerAlertForOrder(
        id,
        order.customerId!,
        alertType
      );
    }

    return updatedOrder;
  }

  /**
   * Atomic: set order → CANCELLED, revert bike → AVAILABLE, clear reservedUntil
   */
  async cancelOrder(id: string, dto: CancelOrderDto, user: any) {
    return this.prisma.client.$transaction(async (tx) => {
      // 1. Fetch order with all successful payment transactions (and their accounts)
      const order = await tx.order.findUnique({
        where: { id },
        include: {
          bike: true,
          transactions: {
            where: { status: { not: PaymentStatus.FAILED } },
            include: {
              account: { select: { id: true, name: true, subtype: true } },
            },
          },
          processedBy: {
            select: { role: true },
          },
        },
      });

      if (!order) {
        throw new NotFoundException(`Order with ID ${id} not found`);
      }

      this.assertOrderAccess(order, user);

      if (order.status === OrderStatus.CANCELLED) {
        throw new BadRequestException(`Order is already cancelled`);
      }

      // 2. Update order: status → CANCELLED
      const updatedOrder = await tx.order.update({
        where: { id },
        data: {
          status: OrderStatus.CANCELLED,
          processedById: user.id,
        },
      });

      // 3. Update bike: status → AVAILABLE, reservedUntil → null, soldAt → null, clear sale price
      await tx.bikeUnit.update({
        where: { id: order.bikeId },
        data: {
          status: BikeStatus.AVAILABLE,
          reservedUntil: null,
          soldAt: null,
          actualSalePrice: null,
        },
      });

      const paymentTransactionsToReverse = order.transactions.filter(
        (txn) => txn.status === PaymentStatus.SUCCESS && !txn.isReversed,
      );

      // 4. Mark each non-failed payment transaction as CANCELLED/reversed individually
      for (const txn of order.transactions) {
        await tx.paymentTransaction.update({
          where: { id: txn.id },
          data: {
            status: PaymentStatus.CANCELLED,
            isReversed: true,
            reversedAt: new Date(),
            reversedById: user.id,
          },
        });
      }

      // 5. Reverse Accounting Entries (sale + payments + COGS/inventory)
      await this.reverseBikeSaleAccounting(tx, order, paymentTransactionsToReverse);

      await tx.auditLog.create({
        data: {
          userId: user.id,
          userRole: user.role,
          action: AuditAction.UPDATE,
          entityType: "ORDER",
          entityId: order.id,
          oldValue: { status: order.status },
          newValue: { status: OrderStatus.CANCELLED, orderNumber: order.orderNumber },
        },
      });

      return {
        order: updatedOrder,
        message: "Order cancelled successfully",
      };
    }, { timeout: 15000 });
  }

  /**
   * Reverse all accounting entries posted when a bike sale was registered:
   *  - original sale (DR Revenue, CR A/R)
   *  - each successful payment (DR A/R, CR payment account)
   *  - COGS + Inventory (DR Inventory, CR COGS)
   * Mirrored for both manual cancellation and expired-reservation auto-cancel.
   * Uses the in-memory `order.transactions` snapshot so it reverses exactly what was booked.
   */
  private async reverseBikeSaleAccounting(tx: any, order: any, paymentTransactionsToReverse: any[]) {
    const sourceRefs = [
      order.orderNumber,
      ...paymentTransactionsToReverse.map((txn) => txn.id),
    ];

    const originalEntries = await tx.journalEntry.findMany({
      where: {
        sourceRef: { in: sourceRefs },
        status: JournalStatus.POSTED,
        isReversal: false,
      },
      include: { lines: true },
      orderBy: { createdAt: "asc" },
    });

    const reversalEntryNos = originalEntries.map((entry) => `REV-${entry.entryNo}`);
    const existingReversals = await tx.journalEntry.findMany({
      where: { entryNo: { in: reversalEntryNos } },
      select: { entryNo: true },
    });
    const existingReversalNos = new Set(existingReversals.map((entry) => entry.entryNo));

    for (const originalEntry of originalEntries) {
      const reversalEntryNo = `REV-${originalEntry.entryNo}`;

      if (existingReversalNos.has(reversalEntryNo)) continue;

      await tx.journalEntry.create({
        data: {
          entryNo: reversalEntryNo,
          date: new Date(),
          description: `Reversal of ${originalEntry.description}`,
          sourceRef: originalEntry.sourceRef,
          status: JournalStatus.POSTED,
          isManual: true,
          isReversal: true,
          reversesJournalEntryId: originalEntry.id,
          lines: {
            create: originalEntry.lines.map((line: any) => ({
              accountId: line.accountId,
              debit: line.credit,
              credit: line.debit,
            })),
          },
        },
      });
    }
  }


  /**
   * Create PaymentTransaction, if method is CASH → immediately set transaction SUCCESS
   * + order → PAID + offer → PAID, set bike → SOLD — all in one transaction
   * For non-cash payments, set transaction to VERIFICATION_PENDING and order to PENDING_PAYMENT
   * For cash payments, set reservationExpiry to 2 days from now
   */
  async recordPayment(orderId: string, dto: RecordPaymentDto, user: any) {
    return this.prisma.client.$transaction(async (tx) => {
      // 1. Fetch order
      const order = await tx.order.findUnique({
        where: { id: orderId },
        include: {
          bike: true,
        },
      });

      if (!order) {
        throw new NotFoundException(`Order with ID ${orderId} not found`);
      }

      this.assertOrderAccess(order, user);

      if (order.status !== OrderStatus.PENDING_PAYMENT && order.status !== OrderStatus.CONFIRMED) {
        throw new BadRequestException(
          `Order is not in PENDING_PAYMENT or CONFIRMED status. Current status: ${order.status}`
        );
      }

      // 2. Check if reservation has expired (for cash payments)
      if (order.reservationExpiry && new Date() > order.reservationExpiry) {
        throw new BadRequestException(
          `Reservation has expired on ${order.reservationExpiry.toISOString()}`
        );
      }

      // 3. Update order with payment method
      await tx.order.update({
        where: { id: orderId },
        data: {
          paymentMethod: dto.method,
        },
      });

      // 4. Update or Create PaymentTransaction
      // If there's an existing transaction (e.g. from customer order), update it to avoid duplicates
      const existingTx = await tx.paymentTransaction.findFirst({
        where: { orderId, status: { in: [PaymentStatus.PENDING, PaymentStatus.VERIFICATION_PENDING] } }
      });

      let transaction: any = existingTx;

      if (existingTx) {
        transaction = await tx.paymentTransaction.update({
          where: { id: existingTx.id },
          data: {
            amount: dto.amount,
            method: dto.method,
            gatewayReference: dto.referenceNumber || null,
            status: PaymentStatus.SUCCESS,
            verifiedAt: new Date(),
            verifiedById: user.id,
            transactionDate: new Date(),
          },
        });
      } else {
        transaction = await tx.paymentTransaction.create({
          data: {
            orderId,
            amount: dto.amount,
            method: dto.method,
            gatewayReference: dto.referenceNumber || null,
            status: PaymentStatus.SUCCESS,
            verifiedAt: new Date(),
            verifiedById: user.id,
            processedById: user.id,
            originalAmount: dto.amount,
            transactionDate: new Date(), // the day this payment was received, not the sale date
          },
        });
      }

      // Fetch accounts for accounting
      const cashAcc = await tx.account.findFirst({ where: { subtype: AccountSubtype.CASH } });
      const arAcc = await tx.account.findFirst({ where: { subtype: AccountSubtype.AR } });
      
      // For online payments: use selected accountId if provided, otherwise fallback to generic BANK account
      let paymentAcc: any = cashAcc;
      if (dto.method !== "CASH") {
        if (dto.accountId) {
          paymentAcc = await tx.account.findUnique({ where: { id: dto.accountId } });
        } else {
          // Fallback: find any bank account for backward compatibility
          paymentAcc = await tx.account.findFirst({ where: { subtype: AccountSubtype.BANK } });
        }
      }

      if (paymentAcc) {
        await tx.paymentTransaction.update({
          where: { id: transaction.id },
          data: { accountId: paymentAcc.id }
        });
      }

      // Create Payment Allocation
      await tx.paymentAllocation.create({
        data: {
          paymentId: transaction.id,
          orderId: orderId,
          allocatedAmount: dto.amount,
        }
      });

      const newPaidAmount = Number(order.paidAmount) + dto.amount;
      const newBalance = Number(order.totalAmount) - newPaidAmount;
      let newPaymentState: PaymentState = PaymentState.PARTIAL;
      if (newPaidAmount >= Number(order.totalAmount)) newPaymentState = PaymentState.PAID;

      // Generate Journal Entry for Payment
      if (paymentAcc && arAcc) {
        await tx.journalEntry.create({
          data: {
            entryNo: `JV-PAY-${transaction.id.substring(0, 8)}`,
            description: `Payment received for order ${order.orderNumber} via ${dto.method}`,
            sourceRef: transaction.id,
            status: JournalStatus.POSTED,
            lines: {
              create: [
                { accountId: paymentAcc.id, debit: dto.amount, credit: 0 },
                { accountId: arAcc.id, debit: 0, credit: dto.amount },
              ]
            }
          }
        });
      }

      // 5. Update order → PAID (if fully paid) or stay in status, bike → SOLD
      let reservationExpiry = order.reservationExpiry;
      if (dto.method === "CASH" && order.pickupType === "ONSITE_PICKUP") {
        // Set reservation expiry to 1 day from now for cash pickups
        reservationExpiry = new Date();
        reservationExpiry.setDate(reservationExpiry.getDate() + 1);
      } else if (dto.method !== "CASH") {
        // If it's fully paid non-cash, no expiry applies
        reservationExpiry = null;
      }

      // Only update status if it's actually changing
      const newStatus = newPaymentState === PaymentState.PAID ? OrderStatus.PAID : order.status;
      const statusData = newStatus !== order.status ? { status: newStatus } : {};

      const updatedOrder = await tx.order.update({
        where: { id: orderId },
        data: {
          ...statusData,
          paymentVerified: true,
          reservationExpiry,
          processedById: user.id,
          paidAmount: newPaidAmount,
          balanceDue: newBalance,
          paymentState: newPaymentState,
        },
      });

      await tx.bikeUnit.update({
        where: { id: order.bikeId },
        data: {
          status: BikeStatus.SOLD,
          soldAt: new Date(),
          reservedUntil: null,
        },
      });

      await tx.auditLog.create({
        data: {
          userId: user.id,
          userRole: user.role,
          action: AuditAction.PAYMENT,
          entityType: "ORDER",
          entityId: orderId,
          newValue: { ...dto, orderNumber: order.orderNumber },
        },
      });

      // No need for payment verification alerts since admin directly recorded it

      return {
        order: updatedOrder,
        transaction,
      };
    });
  }

  /**
   * Branch-scoped order list (used by MANAGER)
   */
  async getOrdersByBranch(branchId: string, user?: any) {
    if (this.isAssignedBranchUser(user) && user.branchId !== branchId) {
      throw new NotFoundException("Orders not found");
    }

    const orders = await this.prisma.client.order.findMany({
      where: { branchId },
      include: {
        bike: {
          include: {
            model: true,
            branch: true,
          },
        },
        processedBy: {
          select: {
            id: true,
            fullName: true,
            email: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    return orders;
  }

  /**
   * Customer-scoped order list by phone number.
   * Returns orders matched by customerPhone OR by the customerId of a registered
   * user account whose phoneNumber matches — so online orders (which carry
   * customerId but may have a different stored phone) are included too.
   */
  async getOrdersByCustomerPhone(phone: string, user?: any) {
    // Look up a registered user account with this phone so we can also match
    // orders that are linked via customerId rather than customerPhone.
    const matchedUser = await this.prisma.client.user.findFirst({
      where: { phoneNumber: phone },
      select: { id: true },
    });

    const where: any = {
      OR: [
        { customerPhone: phone },
        ...(matchedUser ? [{ customerId: matchedUser.id }] : []),
      ],
    };

    // Branch scope must be applied as an AND alongside the OR so it doesn't
    // clobber the OR clause. applyBranchScope writes a flat branchId key, so
    // we handle it manually here.
    if (this.isAssignedBranchUser(user)) {
      where.AND = [{ branchId: user.branchId }];
    }

    const orders = await this.prisma.client.order.findMany({
      where,
      include: {
        bike: {
          include: {
            model: true,
            branch: true,
          },
        },
        branch: true,
      },
      orderBy: { createdAt: "desc" },
    });

    return orders;
  }

  /**
   * Manual sale registration (admin bypasses offer workflow)
   * Handles both ONLINE and ONSITE order types
   */
  async createManualOrder(dto: CreateManualOrderDto, user: any) {
    // Generate order number outside the transaction to avoid timeout
    const { orderNumber, sequence } = await generateSequentialOrderNumber("ORD", this.prisma);

    // Fetch accounts outside transaction to reduce transaction time
    const cashAcc = await this.prisma.client.account.findFirst({ where: { subtype: AccountSubtype.CASH } });
    const arAcc = await this.prisma.client.account.findFirst({ where: { subtype: AccountSubtype.AR } });
    const revAcc = await this.prisma.client.account.findFirst({ where: { subtype: AccountSubtype.REVENUE } });
    const cogsAcc = await this.prisma.client.account.findUnique({ where: { code: '5001' } });
    const inventoryAcc = await this.prisma.client.account.findUnique({ where: { code: '1003' } });

    // Resolve payment account: use explicitly selected account, fall back by subtype
    let paymentAcc: any = null;
    if (dto.paymentMethod === 'CASH') {
      paymentAcc = cashAcc;
    } else if (dto.accountId) {
      paymentAcc = await this.prisma.client.account.findUnique({ where: { id: dto.accountId } });
    }
    if (!paymentAcc) {
      paymentAcc = await this.prisma.client.account.findFirst({ where: { subtype: AccountSubtype.BANK } });
    }

    if (!paymentAcc) {
      throw new BadRequestException(
        "Required payment account not found. Please ensure CASH or BANK accounts exist in the Chart of Accounts."
      );
    }

    if (!arAcc || !revAcc) {
      throw new BadRequestException(
        "Required accounts (AR, Revenue) not found in Chart of Accounts. Please ensure these accounts exist."
      );
    }

    const createdOrder = await this.prisma.client.$transaction(async (tx) => {
      // 1. Find bike with model to get base price
      const bike = await tx.bikeUnit.findUnique({
        where: { chassisNumber: dto.chassisNumber },
        include: {
          branch: true,
          model: true,
        },
      });

      if (!bike) {
        throw new NotFoundException(`Bike with chassis ${dto.chassisNumber} not found`);
      }

      if (this.isAssignedBranchUser(user) && bike.branchId !== user.branchId) {
        throw new NotFoundException(`Bike with chassis ${dto.chassisNumber} not found`);
      }

      if (bike.status !== BikeStatus.AVAILABLE) {
        throw new BadRequestException(`Bike is not available for sale`);
      }

      // 2. Determine order type and calculate price
      const orderType = dto.orderType || "ONSITE";
      let finalSalePrice: number;
      let isOnlineOrder: boolean;

      if (orderType === "ONLINE") {
        const globalDiscountSetting = await tx.systemSetting.findUnique({ where: { key: "GLOBAL_BIKE_DISCOUNT" } });
        const globalDiscount = globalDiscountSetting?.value ? parseFloat(globalDiscountSetting.value) : 0;
        const individualDiscount = bike.onlineDiscountPercent ? Number(bike.onlineDiscountPercent) : 0;
        const effectiveDiscount = globalDiscount + individualDiscount;

        const basePrice = Number(bike.model.basePrice);
        finalSalePrice = basePrice * (1 - effectiveDiscount / 100);
        isOnlineOrder = true;
      } else {
        // ONSITE: use actualSalePrice if provided, otherwise use salePrice
        finalSalePrice = dto.actualSalePrice || dto.salePrice;
        isOnlineOrder = false;
      }

      // 3. Use pre-generated order number

      // 4. Validate Installment Rule
      const isInstallment = dto.isInstallmentPlan || false;
      const initialPayment = dto.initialPaymentAmount !== undefined ? dto.initialPaymentAmount : finalSalePrice;

      const balance = finalSalePrice - initialPayment;
      let paymentState: PaymentState = PaymentState.DUE;
      if (initialPayment >= finalSalePrice) paymentState = PaymentState.PAID;
      else if (initialPayment > 0) paymentState = PaymentState.PARTIAL;

      // 5. Set expiresAt to 1 week from now (for manual orders that might be pending payment)
      const expiresAt = new Date();
      expiresAt.setDate(expiresAt.getDate() + 7);

      // 6. Create Order
      const order = await tx.order.create({
        data: {
          orderNumber,
          bikeId: bike.id,
          branchId: bike.branchId,
          customerName: dto.customerName,
          customerPhone: dto.customerPhone,
          customerCNIC: dto.customerCNIC,
          customerAddress: dto.customerAddress,
          paymentMethod: dto.paymentMethod,
          status: paymentState === PaymentState.PAID ? OrderStatus.DELIVERED : paymentState === PaymentState.PARTIAL ? OrderStatus.CONFIRMED : OrderStatus.PENDING_PAYMENT,
          paymentVerified: true,
          expiresAt,
          processedById: user.id,
          isOnlineOrder,
          orderType,
          pickupType: orderType === "ONLINE" ? "DELIVERY" : "ONSITE_PICKUP",
          customerId: dto.customerId ?? null,
          totalAmount: finalSalePrice,
          paidAmount: initialPayment,
          balanceDue: balance,
          isInstallmentPlan: isInstallment,
          paymentState,
          saleDate: dto.saleDate || new Date(),
        },
      });

      // 6. Update Bike
      await tx.bikeUnit.update({
        where: { id: bike.id },
        data: {
          status: BikeStatus.SOLD,
          soldAt: new Date(),
          reservedUntil: null,
          actualSalePrice: finalSalePrice,
        },
      });

      // 8. Create PaymentTransaction & Allocations & Journal Entries
      let transaction: any = null;
      if (initialPayment > 0) {
        transaction = await tx.paymentTransaction.create({
          data: {
            orderId: order.id,
            amount: initialPayment,
            method: dto.paymentMethod,
            status: PaymentStatus.SUCCESS,
            verifiedAt: new Date(),
            verifiedById: user.id,
            accountId: paymentAcc?.id,
            processedById: user.id,
            originalAmount: initialPayment,
            transactionDate: dto.saleDate || new Date(),
          },
        });
        await tx.paymentAllocation.create({
          data: {
            paymentId: transaction.id,
            orderId: order.id,
            allocatedAmount: initialPayment,
          }
        });
      }


      return { order, bike, finalSalePrice, initialPayment };
    });

    // Save sequence number after successful transaction
    const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    const sequenceKey = `ORDER_SEQUENCE_${dateStr}`;
    await this.prisma.client.systemSetting.upsert({
      where: { key: sequenceKey },
      create: {
        key: sequenceKey,
        value: sequence.toString()
      },
      update: {
        value: sequence.toString()
      }
    });

    // Create journal entries AFTER transaction commits to avoid timeout
    const { order, bike, finalSalePrice, initialPayment } = createdOrder;
    const costOfGoods = Number(bike.purchaseCost || 0);

    // Revenue Recognition Journal Entry
    await this.prisma.client.journalEntry.create({
      data: {
        entryNo: `JV-SALE-${order.orderNumber}`,
        description: `Sale registered for ${order.orderNumber}`,
        sourceRef: order.orderNumber,
        status: JournalStatus.POSTED,
        lines: {
          create: [
            { accountId: arAcc.id, debit: finalSalePrice, credit: 0 },
            { accountId: revAcc.id, debit: 0, credit: finalSalePrice },
          ]
        }
      }
    });

    if (costOfGoods > 0 && cogsAcc && inventoryAcc) {
      await this.prisma.client.journalEntry.create({
        data: {
          entryNo: `JV-COGS-${order.orderNumber}`,
          description: `Cost of Goods Sold for ${order.orderNumber}`,
          sourceRef: order.orderNumber,
          status: JournalStatus.POSTED,
          lines: {
            create: [
              { accountId: cogsAcc.id, debit: costOfGoods, credit: 0 },
              { accountId: inventoryAcc.id, debit: 0, credit: costOfGoods },
            ]
          }
        }
      });
    }

    // Receipt Journal Entry (if payment was made)
    if (initialPayment > 0 && paymentAcc && arAcc) {
      const transaction = await this.prisma.client.paymentTransaction.findFirst({
        where: { orderId: order.id }
      });

      if (transaction) {
        await this.prisma.client.journalEntry.create({
          data: {
            entryNo: `JV-PAY-${transaction.id.substring(0, 8)}`,
            description: `Payment received for ${order.orderNumber} via ${dto.paymentMethod}`,
            sourceRef: transaction.id,
            status: JournalStatus.POSTED,
            lines: {
              create: [
                { accountId: paymentAcc.id, debit: initialPayment, credit: 0 },
                { accountId: arAcc.id, debit: 0, credit: initialPayment },
              ]
            }
          }
        });
      }
    }

    // Create audit log AFTER transaction commits to avoid timeout
    await this.prisma.client.auditLog.create({
      data: {
        userId: user.id,
        userRole: user.role,
        action: AuditAction.CREATE,
        entityType: "ORDER",
        entityId: order.id,
        newValue: { ...dto, orderNumber: order.orderNumber },
      },
    });

    // Create alerts for users based on their role AFTER transaction commits
    await this.orderAlertsService.createAlertsForOrder(order.id, AlertType.NEW_ORDER);

    return order;
  }

  /**
   * Register an online sale with automatic 2% discount from base price
   */
  async registerOnlineSale(dto: CreateManualOrderDto, user: any) {
    return this.createManualOrder(
      { ...dto, orderType: OrderType.ONLINE },
      user
    );
  }

  /**
   * Register an onsite sale with custom pricing (no validation)
   */
  async registerOnsiteSale(dto: CreateManualOrderDto, user: any) {
    return this.createManualOrder(
      { ...dto, orderType: OrderType.ONSITE, actualSalePrice: dto.salePrice },
      user
    );
  }

  /**
   * Mark order as completed for onsite purchases
   * Used when customer buys in person at branch
   */
  async markOrderAsCompletedOnsite(orderId: string, user: any) {
    return this.prisma.client.$transaction(async (tx) => {
      // 1. Fetch order
      const order = await tx.order.findUnique({
        where: { id: orderId },
        include: {
          bike: true,
          delivery: true,
        },
      });

      if (!order) {
        throw new NotFoundException(`Order with ID ${orderId} not found`);
      }

      // 2. Verify order is in PAID or CONFIRMED status
      if (order.status !== OrderStatus.PAID && order.status !== OrderStatus.CONFIRMED) {
        throw new BadRequestException(
          `Order must be in PAID or CONFIRMED status to be marked as completed onsite. Current status: ${order.status}`
        );
      }

      // 3. Update order status to DELIVERED
      const updatedOrder = await tx.order.update({
        where: { id: orderId },
        data: {
          status: OrderStatus.DELIVERED,
          processedById: user.id,
        },
      });

      // 4. Update bike status to SOLD if not already
      if (order.bike.status !== BikeStatus.SOLD) {
        await tx.bikeUnit.update({
          where: { id: order.bikeId },
          data: {
            status: BikeStatus.SOLD,
            soldAt: new Date(),
            reservedUntil: null,
          },
        });
      }

      // 5. Handle delivery request if one exists
      if (order.delivery) {
        await tx.deliveryRequest.update({
          where: { id: order.delivery.id },
          data: {
            status: "DELIVERED",
            deliveredAt: new Date(),
          },
        });
      }

      // 6. Create audit log entry
      await tx.auditLog.create({
        data: {
          userId: user.id,
          userRole: user.role,
          action: AuditAction.UPDATE,
          entityType: "ORDER",
          entityId: orderId,
          oldValue: { status: order.status },
          newValue: { status: OrderStatus.DELIVERED, completedOnsite: true, orderNumber: order.orderNumber },
        },
      });

      return updatedOrder;
    });
  }

  /**
   * Mark order as picked up by customer (no delivery)
   * Used when customer picks up the bike at the branch themselves
   */
  async markAsPickedByCustomer(orderId: string, user: any) {
    return this.prisma.client.$transaction(async (tx) => {
      // 1. Fetch order
      const order = await tx.order.findUnique({
        where: { id: orderId },
        include: {
          bike: true,
          delivery: true,
        },
      });

      if (!order) {
        throw new NotFoundException(`Order with ID ${orderId} not found`);
      }

      // 2. Verify order is in CONFIRMED status
      if (order.status !== OrderStatus.CONFIRMED) {
        throw new BadRequestException(
          `Order must be in CONFIRMED status to be marked as picked by customer. Current status: ${order.status}`
        );
      }

      // 3. Verify no delivery request exists (customer is picking up themselves)
      if (order.delivery) {
        throw new BadRequestException(
          `Cannot mark order as picked by customer when a delivery request exists`
        );
      }

      // 4. Update order status to DELIVERED
      const updatedOrder = await tx.order.update({
        where: { id: orderId },
        data: {
          status: OrderStatus.DELIVERED,
          processedById: user.id,
        },
      });

      // 5. Update bike status to SOLD
      if (order.bike.status !== BikeStatus.SOLD) {
        await tx.bikeUnit.update({
          where: { id: order.bikeId },
          data: {
            status: BikeStatus.SOLD,
            soldAt: new Date(),
            reservedUntil: null,
          },
        });
      }

      // 6. Create audit log entry
      await tx.auditLog.create({
        data: {
          userId: user.id,
          userRole: user.role,
          action: AuditAction.UPDATE,
          entityType: "ORDER",
          entityId: orderId,
          oldValue: { status: order.status },
          newValue: { status: OrderStatus.DELIVERED, pickedByCustomer: true, orderNumber: order.orderNumber },
        },
      });

      return updatedOrder;
    });
  }

  /**
   * Get orders awaiting payment verification
   * For ADMIN and MANAGER roles
   */
  async getPendingVerificationOrders(user: any) {
    const where: any = {
      transactions: {
        some: {
          status: PaymentStatus.VERIFICATION_PENDING,
        },
      },
    };

    this.applyBranchScope(where, user);

    const orders = await this.prisma.client.order.findMany({
      where,
      include: {
        bike: {
          include: {
            model: true,
            branch: true,
          },
        },
        branch: true,
        transactions: {
          where: {
            status: PaymentStatus.VERIFICATION_PENDING,
          },
        },
        processedBy: {
          select: {
            id: true,
            fullName: true,
            email: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    return orders;
  }

  /**
   * Upload payment proof for an order
   * For ADMIN, MANAGER, SALES_STAFF, and CUSTOMER roles
   */
  async uploadPaymentProof(orderId: string, dto: UploadPaymentProofDto, user: any) {
    const order = await this.getOrderById(orderId, user);

    if (order.status !== OrderStatus.PENDING_PAYMENT) {
      throw new BadRequestException(
        `Cannot upload payment proof for order in ${order.status} status`
      );
    }

    // Find the pending transaction
    const transaction = await this.prisma.client.paymentTransaction.findFirst({
      where: {
        orderId,
        status: { in: [PaymentStatus.PENDING, PaymentStatus.VERIFICATION_PENDING] },
      },
    });

    if (!transaction) {
      throw new BadRequestException(
        "No pending transaction found for this order"
      );
    }

    // Update transaction with payment proof URL and status
    const updatedTransaction = await this.prisma.client.paymentTransaction.update({
      where: { id: transaction.id },
      data: {
        paymentProofUrl: dto.paymentProofUrl,
        status: PaymentStatus.VERIFICATION_PENDING,
      },
    });

    await this.prisma.client.auditLog.create({
      data: {
        userId: user.id,
        userRole: user.role,
        action: AuditAction.UPDATE,
        entityType: "PAYMENT_TRANSACTION",
        entityId: transaction.id,
        newValue: JSON.stringify({ paymentProofUrl: dto.paymentProofUrl }),
      },
    });

    return updatedTransaction;
  }

  /**
   * Verify payment for an order
   * For ADMIN and MANAGER roles
   * Updates transaction to SUCCESS, order to PAID, and bike to SOLD
   */
  async verifyPayment(orderId: string, dto: VerifyPaymentDto, user: any) {
    // Fetch order first to get customerId for notification
    const order = await this.prisma.client.order.findUnique({
      where: { id: orderId },
    });

    if (!order) {
      throw new NotFoundException(`Order with ID ${orderId} not found`);
    }

    const result = await this.prisma.client.$transaction(async (tx) => {
      // 1. Fetch order
      const order = await tx.order.findUnique({
        where: { id: orderId },
        include: {
          bike: true,
        },
      });

      if (!order) {
        throw new NotFoundException(`Order with ID ${orderId} not found`);
      }

      this.assertOrderAccess(order, user);

      if (order.status !== OrderStatus.PENDING_PAYMENT) {
        throw new BadRequestException(
          `Order is not in PENDING_PAYMENT status. Current status: ${order.status}`
        );
      }

      // 2. Fetch transaction
      const transaction = await tx.paymentTransaction.findUnique({
        where: { id: dto.transactionId },
      });

      if (!transaction) {
        throw new NotFoundException(`Transaction with ID ${dto.transactionId} not found`);
      }

      if (transaction.orderId !== orderId) {
        throw new BadRequestException(`Transaction does not belong to this order`);
      }

      if (transaction.status !== PaymentStatus.VERIFICATION_PENDING) {
        throw new BadRequestException(
          `Transaction is not in VERIFICATION_PENDING status. Current status: ${transaction.status}`
        );
      }

      let updatedTransaction;
      let updatedOrder;

      if (dto.isApproved) {
        // 3. Update transaction to SUCCESS
        updatedTransaction = await tx.paymentTransaction.update({
          where: { id: dto.transactionId },
          data: {
            status: PaymentStatus.SUCCESS,
            verifiedAt: new Date(),
            verifiedById: user.id,
          },
        });

        // The advance payment was already recorded on paidAmount at order creation.
        // No need to change paidAmount/balanceDue here — they are already correct.
        // Move order to PAID only if balanceDue is 0 (full payment), else CONFIRMED.
        const isFullyPaid = Number(order.balanceDue) <= 0;

        // 4. Update order to PAID or CONFIRMED
        updatedOrder = await tx.order.update({
          where: { id: orderId },
          data: {
            status: isFullyPaid ? OrderStatus.PAID : OrderStatus.CONFIRMED,
            paymentVerified: true,
            processedById: user.id,
            paymentState: isFullyPaid ? PaymentState.PAID : PaymentState.PARTIAL,
          },
        });

        // 5. Update bike to SOLD
        await tx.bikeUnit.update({
          where: { id: order.bikeId },
          data: {
            status: BikeStatus.SOLD,
            soldAt: new Date(),
            reservedUntil: null,
          },
        });

        // 6. Generate Receipt Journal Entry for the advance payment
        const arAcc = await tx.account.findFirst({ where: { subtype: AccountSubtype.AR } });

        // Resolve the payment account: prefer the account the customer selected at order time,
        // fall back to subtype-based lookup for backward compatibility.
        let paymentAcc: any = null;
        if (updatedTransaction.method === "CASH") {
          paymentAcc = await tx.account.findFirst({ where: { subtype: AccountSubtype.CASH } });
        } else if (order.paymentAccountId) {
          paymentAcc = await tx.account.findUnique({ where: { id: order.paymentAccountId } });
        }
        if (!paymentAcc) {
          // fallback: first BANK account
          paymentAcc = await tx.account.findFirst({ where: { subtype: AccountSubtype.BANK } });
        }

        if (paymentAcc && arAcc) {
          // Link the transaction to the resolved account
          await tx.paymentTransaction.update({
            where: { id: updatedTransaction.id },
            data: { accountId: paymentAcc.id },
          });

          await tx.journalEntry.create({
            data: {
              entryNo: `JV-PAY-${updatedTransaction.id.substring(0, 8)}`,
              description: `Advance payment verified for order ${order.orderNumber} via ${updatedTransaction.method}`,
              sourceRef: updatedTransaction.id,
              status: JournalStatus.POSTED,
              lines: {
                create: [
                  { accountId: paymentAcc.id, debit: Number(updatedTransaction.amount), credit: 0 },
                  { accountId: arAcc.id, debit: 0, credit: Number(updatedTransaction.amount) },
                ]
              }
            }
          });
        }

        // 7. Create audit log entry
        await tx.auditLog.create({
          data: {
            userId: user.id,
            userRole: user.role,
            action: AuditAction.PAYMENT,
            entityType: "ORDER",
            entityId: orderId,
            newValue: { paymentVerified: true, orderNumber: order.orderNumber },
          },
        });
      } else {
        // 3. Update transaction to FAILED
        updatedTransaction = await tx.paymentTransaction.update({
          where: { id: dto.transactionId },
          data: {
            status: PaymentStatus.FAILED,
            failureReason: dto.reason || "Payment proof rejected by admin",
            verifiedAt: new Date(),
            verifiedById: user.id,
          },
        });

        // 4. Update order to CANCELLED
        updatedOrder = await tx.order.update({
          where: { id: orderId },
          data: {
            status: OrderStatus.CANCELLED,
            processedById: user.id,
          },
        });

        // 5. Reverse Sale JV
        const arAcc = await tx.account.findFirst({ where: { subtype: AccountSubtype.AR } });
        const revAcc = await tx.account.findFirst({ where: { subtype: AccountSubtype.REVENUE } });
        
        if (arAcc && revAcc) {
          await tx.journalEntry.create({
            data: {
              entryNo: `JV-REV-${order.orderNumber}`,
              description: `Reversal of sale for ${order.orderNumber} due to failed payment`,
              sourceRef: order.orderNumber,
              status: JournalStatus.POSTED,
              lines: {
                create: [
                  { accountId: revAcc.id, debit: Number(order.totalAmount), credit: 0 },
                  { accountId: arAcc.id, debit: 0, credit: Number(order.totalAmount) },
                ]
              }
            }
          });
        }

        // 6. Update bike to AVAILABLE
        await tx.bikeUnit.update({
          where: { id: order.bikeId },
          data: {
            status: BikeStatus.AVAILABLE,
            soldAt: null,
            reservedUntil: null,
          },
        });

        // 7. Create audit log entry
        await tx.auditLog.create({
          data: {
            userId: user.id,
            userRole: user.role,
            action: AuditAction.PAYMENT,
            entityType: "ORDER",
            entityId: orderId,
            newValue: { paymentVerified: false, reason: dto.reason, orderNumber: order.orderNumber },
          },
        });
      }

      return {
        order: updatedOrder,
        transaction: updatedTransaction,
      };
    });

    // AFTER transaction commits, send customer notification
    if (order.customerId) {
      const alertType = dto.isApproved 
        ? AlertType.PAYMENT_VERIFIED 
        : AlertType.PAYMENT_FAILED;
      
      await this.orderAlertsService.createCustomerAlertForOrder(
        orderId,
        order.customerId!,
        alertType
      );
    }

    return result;
  }

  /**
   * Expire reservations that have passed their reservationExpiry
   * Sets order to CANCELLED, bike back to AVAILABLE
   * Can be called by scheduled job or manually
   */
  async expireReservations() {
    const now = new Date();

    const expiredOrders = await this.prisma.client.order.findMany({
      where: {
        reservationExpiry: {
          lt: now,
        },
        status: {
          in: [OrderStatus.PAID, OrderStatus.PENDING_PAYMENT],
        },
      },
      include: {
        bike: true,
        transactions: {
          where: { status: { not: PaymentStatus.FAILED } },
          include: {
            account: { select: { id: true, name: true, subtype: true } },
          },
        },
      },
    });

    const results: Array<{
      orderId: string;
      orderNumber: string;
      success: boolean;
      error?: string;
    }> = [];

    for (const order of expiredOrders) {
      try {
        await this.prisma.client.$transaction(async (tx) => {
          // Update order to CANCELLED
          await tx.order.update({
            where: { id: order.id },
            data: {
              status: OrderStatus.CANCELLED,
            },
          });

          // Return bike to inventory and clear its sale price
          await tx.bikeUnit.update({
            where: { id: order.bikeId },
            data: {
              status: BikeStatus.AVAILABLE,
              soldAt: null,
              reservedUntil: null,
              actualSalePrice: null,
            },
          });

          // Mark each non-failed payment transaction as CANCELLED/reversed
          for (const txn of order.transactions) {
            await tx.paymentTransaction.update({
              where: { id: txn.id },
              data: {
                status: PaymentStatus.CANCELLED,
                isReversed: true,
                reversedAt: new Date(),
              },
            });
          }

          const paymentTransactionsToReverse = order.transactions.filter(
            (txn) => txn.status === PaymentStatus.SUCCESS && !txn.isReversed,
          );

          // Reverse the sale + payment + COGS/inventory accounting entries
          await this.reverseBikeSaleAccounting(tx, order, paymentTransactionsToReverse);

          // Create audit log
          await tx.auditLog.create({
            data: {
              action: AuditAction.UPDATE,
              entityType: "ORDER",
              entityId: order.id,
              newValue: JSON.stringify({
                status: OrderStatus.CANCELLED,
                reason: "Reservation expired"
              }),
            },
          });

          // Create alert for reservation expiry
          await this.orderAlertsService.createAlertsForOrder(order.id, AlertType.EXPIRY_WARNING);
        });

        results.push({
          orderId: order.id,
          orderNumber: order.orderNumber,
          success: true,
        });
      } catch (error: any) {
        results.push({
          orderId: order.id,
          orderNumber: order.orderNumber,
          success: false,
          error: error.message,
        });
      }
    }

    return {
      total: expiredOrders.length,
      processed: results.length,
      results,
    };
  }

  /**
   * Get revenue summary with filters
   */
  async revenueSummary(query: RevenueQueryDto, user?: any) {
    const now = new Date();
    let dateFrom: Date;
    let dateTo: Date;

    // Calculate date range based on duration
    switch (query.duration) {
      case RevenueDuration.WEEKLY:
        dateFrom = new Date(now);
        dateFrom.setDate(dateFrom.getDate() - 7);
        dateTo = now;
        break;
      case RevenueDuration.MONTHLY:
        dateFrom = new Date(now);
        dateFrom.setMonth(dateFrom.getMonth() - 1);
        dateTo = now;
        break;
      case RevenueDuration.ANNUAL:
        dateFrom = new Date(now);
        dateFrom.setFullYear(dateFrom.getFullYear() - 1);
        dateTo = now;
        break;
      case RevenueDuration.CUSTOM:
        if (!query.dateFrom || !query.dateTo) {
          throw new BadRequestException("dateFrom and dateTo are required for CUSTOM duration");
        }
        dateFrom = new Date(query.dateFrom);
        dateTo = new Date(query.dateTo);
        break;
      default:
        throw new BadRequestException("Invalid duration");
    }

    const where: any = {
      createdAt: {
        gte: dateFrom,
        lte: dateTo,
      },
      status: {
        in: [OrderStatus.PAID, OrderStatus.CONFIRMED, OrderStatus.READY_FOR_DELIVERY, OrderStatus.DELIVERED],
      },
    };

    // Apply branch filter
    if (query.branchId) {
      where.branchId = query.branchId;
    }

    // Apply branch scope for non-admin users
    this.applyBranchScope(where, user);

    // Get orders with transactions
    const orders = await this.prisma.client.order.findMany({
      where,
      include: {
        transactions: {
          where: {
            status: PaymentStatus.SUCCESS,
          },
        },
        branch: true,
      },
    });

    // Calculate revenue metrics
    const totalRevenue = orders.reduce((sum, order) => {
      const orderRevenue = order.transactions.reduce((txSum, tx) => txSum + Number(tx.amount), 0);
      return sum + orderRevenue;
    }, 0);

    const totalOrders = orders.length;
    const averageOrderValue = totalOrders > 0 ? totalRevenue / totalOrders : 0;

    // Group by branch
    const revenueByBranch = orders.reduce((acc, order) => {
      const branchId = order.branchId;
      const branchRevenue = order.transactions.reduce((sum, tx) => sum + Number(tx.amount), 0);

      if (!acc[branchId]) {
        acc[branchId] = {
          branchId,
          branchName: order.branch.name,
          revenue: 0,
          orderCount: 0,
        };
      }

      acc[branchId].revenue += branchRevenue;
      acc[branchId].orderCount += 1;

      return acc;
    }, {} as Record<string, any>);

    return {
      duration: query.duration,
      dateFrom,
      dateTo,
      totalRevenue,
      totalOrders,
      averageOrderValue,
      revenueByBranch: Object.values(revenueByBranch),
    };
  }
}
