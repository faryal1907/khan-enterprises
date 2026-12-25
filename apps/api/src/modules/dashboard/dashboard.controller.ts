import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { DashboardService } from './dashboard.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';

@Controller('dashboard')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('ADMIN', 'MANAGER', 'SALES_STAFF')
export class DashboardController {
  constructor(private readonly dashboardService: DashboardService) {}

  @Get('stats')
  async getStats(@CurrentUser() user: any) {
    return this.dashboardService.getStats(user);
  }

  @Get('profit-history')
  @Roles('ADMIN', 'MANAGER')
  async getProfitHistory(
    @CurrentUser() user: any,
    @Query('type') type?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.dashboardService.getProfitHistory(user, {
      type: type === 'SALES' || type === 'OTHER' ? type : undefined,
      page: Math.max(1, Number.parseInt(page ?? '', 10) || 1),
      limit: Math.min(100, Math.max(1, Number.parseInt(limit ?? '', 10) || 25)),
    });
  }
}
