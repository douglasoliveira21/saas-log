import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Injectable, NotFoundException, Param, ParseUUIDPipe, Put, Query } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsBoolean, IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';
import { AuditService } from '../audit/audit.service';
import { AuthContext, CurrentAuth, RequirePermissions } from '../common/auth';
import { PrismaService } from '../prisma/prisma.service';
import { localToday } from './cutoff';
import { DueRule, nextDueDates } from './payment';

type Tx = Prisma.TransactionClient;

/** Quem pode definir as regras e alterar um vencimento travado (administrador). */
export const canOverrideDue = (ctx: AuthContext) => ctx.permissions.has('company.manage');

/** Regra que vale para a venda: a do cliente, senão a do vendedor, senão o padrão da empresa. */
export async function resolveDueRule(tx: Tx, tenantId: string, customerId: string, salespersonId?: string | null): Promise<DueRule | null> {
  const rows = await tx.paymentDueRule.findMany({
    where: { tenantId, OR: [{ customerId }, ...(salespersonId ? [{ salespersonId }] : []), { customerId: null, salespersonId: null }] },
  });
  const r = rows.find((x) => x.customerId) ?? rows.find((x) => x.salespersonId) ?? rows[0];
  if (!r) return null;
  return { source: r.customerId ? 'CUSTOMER' : r.salespersonId ? 'SALESPERSON' : 'DEFAULT', days: r.days, minDays: r.minDays, locked: r.locked };
}

class DueRuleDto {
  @IsOptional() @IsUUID() salespersonId?: string;
  @IsOptional() @IsUUID() customerId?: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(31) @ArrayUnique() @IsInt({ each: true }) @Min(1, { each: true }) @Max(31, { each: true }) days: number[];
  @IsOptional() @IsInt() @Min(0) @Max(90) minDays?: number;
  @IsOptional() @IsBoolean() locked?: boolean;
}
class DueRuleQuery {
  @IsUUID() customerId: string;
  @IsOptional() @IsUUID() salespersonId?: string;
}

@Injectable()
export class DueRulesService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  list(ctx: AuthContext) {
    return this.prisma.withContext(ctx, async (tx) => {
      const rows = await tx.paymentDueRule.findMany({ where: { tenantId: ctx.tenantId! }, include: { customer: { select: { name: true } }, salesperson: { select: { name: true } } } });
      const rank = (r: (typeof rows)[number]) => (r.customerId ? 2 : r.salespersonId ? 1 : 0);
      return rows.sort((a, b) => rank(a) - rank(b) || (a.customer?.name ?? a.salesperson?.name ?? '').localeCompare(b.customer?.name ?? b.salesperson?.name ?? '', 'pt-BR'));
    });
  }

  /** Cria ou substitui a regra do alvo (padrão, vendedor ou cliente). */
  save(ctx: AuthContext, dto: DueRuleDto) {
    if (dto.customerId && dto.salespersonId) throw new BadRequestException('Escolha cliente ou vendedor, não os dois.');
    return this.prisma.withContext(ctx, async (tx) => {
      const tenantId = ctx.tenantId!;
      if (dto.customerId && !(await tx.customer.findFirst({ where: { id: dto.customerId, tenantId }, select: { id: true } }))) throw new BadRequestException('Cliente inválido.');
      if (dto.salespersonId && !(await tx.salesperson.findFirst({ where: { id: dto.salespersonId, tenantId }, select: { id: true } }))) throw new BadRequestException('Vendedor inválido.');
      const target = { customerId: dto.customerId ?? null, salespersonId: dto.salespersonId ?? null };
      const data = { days: [...dto.days].sort((a, b) => a - b), minDays: dto.minDays ?? 1, locked: dto.locked ?? false };
      const current = await tx.paymentDueRule.findFirst({ where: { tenantId, ...target }, select: { id: true } });
      const row = current
        ? await tx.paymentDueRule.update({ where: { id: current.id }, data })
        : await tx.paymentDueRule.create({ data: { tenantId, ...target, ...data } });
      await this.audit.record(tx, ctx, { action: 'payment_due_rule.saved', entity: 'payment_due_rule', entityId: row.id, metadata: { ...target, ...data } });
      return row;
    });
  }

  remove(ctx: AuthContext, id: string) {
    return this.prisma.withContext(ctx, async (tx) => {
      const row = await tx.paymentDueRule.findFirst({ where: { id, tenantId: ctx.tenantId! } });
      if (!row) throw new NotFoundException('Regra não encontrada.');
      await tx.paymentDueRule.delete({ where: { id } });
      await this.audit.record(tx, ctx, { action: 'payment_due_rule.removed', entity: 'payment_due_rule', entityId: id, metadata: { customerId: row.customerId, salespersonId: row.salespersonId, days: row.days } });
      return { id };
    });
  }

  /** Para a tela do pedido: regra que vale, próximas datas e se o usuário pode alterar. */
  forSale(ctx: AuthContext, q: DueRuleQuery) {
    return this.prisma.withContext(ctx, async (tx) => {
      // mesma escolha de vendedor da gravação do pedido: quem não vê todas as vendas só vende em seu próprio nome
      let salespersonId = ctx.permissions.has('sales.view_all') ? q.salespersonId : undefined;
      if (!salespersonId) salespersonId = (await tx.salesperson.findFirst({ where: { tenantId: ctx.tenantId!, userId: ctx.userId, active: true }, select: { id: true } }))?.id;
      const rule = await resolveDueRule(tx, ctx.tenantId!, q.customerId, salespersonId);
      return { rule, canOverride: canOverrideDue(ctx), dates: rule ? nextDueDates(localToday(), rule) : [] };
    });
  }
}

@Controller()
export class DueRulesController {
  constructor(private readonly svc: DueRulesService) {}

  @Get('payment-due-rules') @RequirePermissions('company.manage')
  list(@CurrentAuth() ctx: AuthContext) { return this.svc.list(ctx); }

  @Put('payment-due-rules') @RequirePermissions('company.manage')
  save(@CurrentAuth() ctx: AuthContext, @Body() dto: DueRuleDto) { return this.svc.save(ctx, dto); }

  @Delete('payment-due-rules/:id') @HttpCode(200) @RequirePermissions('company.manage')
  remove(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.svc.remove(ctx, id); }

  @Get('sales/due-rule') @RequirePermissions('sales.view')
  forSale(@CurrentAuth() ctx: AuthContext, @Query() q: DueRuleQuery) { return this.svc.forSale(ctx, q); }
}
