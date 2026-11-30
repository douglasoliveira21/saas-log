import { BadRequestException, Body, Controller, Get, Injectable, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { IsNumber, IsUUID, Min } from 'class-validator';
import { AuthContext, CurrentAuth, RequirePermissions } from '../common/auth';
import { AuditService } from '../audit/audit.service';
import { fromCents, toCents } from '../commissions/commissions.service';
import { PrismaService } from '../prisma/prisma.service';

type Tx = Prisma.TransactionClient;
export async function lockCreditCustomer(tx: Tx, tenant: string, customer: string) {
  const rows = await tx.$queryRaw`SELECT id FROM customers WHERE tenant_id = ${tenant}::uuid AND id = ${customer}::uuid FOR UPDATE`;
  if (!(rows as unknown[]).length) throw new BadRequestException('Cliente não encontrado.');
}
export async function creditBalance(tx: Tx, tenantId: string, customerId: string) {
  return toCents((await tx.customerCreditEntry.aggregate({ where: { tenantId, customerId }, _sum: { amount: true } }))._sum.amount ?? 0);
}

/** Abatimento sem movimento de caixa: preserva o valor anterior no livro e na auditoria. */
export async function applyCustomerCredit(tx: Tx, ctx: AuthContext, titleId: string, cents: number, customerId: string, reason: string) {
  await tx.$queryRaw`SELECT id FROM financial_titles WHERE tenant_id = ${ctx.tenantId}::uuid AND id = ${titleId}::uuid FOR UPDATE`;
  const title = await tx.financialTitle.findFirst({ where: { id: titleId, tenantId: ctx.tenantId!, customerId, direction: 'RECEIVABLE', status: { in: ['OPEN', 'PARTIAL'] } } });
  if (!title) throw new BadRequestException('Título em aberto do cliente não encontrado.');
  if (await tx.titleBoletoFile.findUnique({ where: { tenantId_titleId: { tenantId: ctx.tenantId!, titleId } } })) throw new BadRequestException('Este título possui boleto bancário anexado. Faça a baixa/alteração no banco e remova o arquivo antigo antes do abatimento.');
  const remaining = toCents(title.amount) - toCents(title.paidPrincipal);
  const balance = await creditBalance(tx, ctx.tenantId!, customerId);
  if (!Number.isSafeInteger(cents) || cents <= 0 || cents > remaining || cents > balance) throw new BadRequestException('Crédito insuficiente ou valor maior que o saldo da parcela.');
  await tx.customerCreditEntry.create({ data: { tenantId: ctx.tenantId!, customerId, titleId, amount: fromCents(-cents), reason, createdById: ctx.userId } });
  const amount = toCents(title.amount) - cents;
  await tx.financialTitle.update({ where: { id: titleId }, data: amount === 0 ? { status: 'CANCELLED', cancelledAt: new Date(), cancelReason: 'Compensado integralmente por crédito de devolução' } : { amount: fromCents(amount), status: amount === toCents(title.paidPrincipal) ? 'PAID' : toCents(title.paidPrincipal) > 0 ? 'PARTIAL' : 'OPEN' } });
  return { before: title.amount.toString(), after: fromCents(amount), applied: fromCents(cents) };
}

class ApplyDto {
  @IsUUID() titleId: string;
  @IsNumber({ maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false }) @Min(0.01) amount: number;
}
@Injectable()
export class CustomerCreditsService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}
  get(ctx: AuthContext, customerId: string) {
    return this.prisma.withContext(ctx, async tx => {
      if (!await tx.customer.findFirst({ where: { id: customerId, tenantId: ctx.tenantId! } })) throw new BadRequestException('Cliente não encontrado.');
      return { balance: fromCents(await creditBalance(tx, ctx.tenantId!, customerId)), entries: await tx.customerCreditEntry.findMany({ where: { tenantId: ctx.tenantId!, customerId }, orderBy: { createdAt: 'desc' }, take: 200 }) };
    });
  }
  apply(ctx: AuthContext, customerId: string, dto: ApplyDto) {
    return this.prisma.withContext(ctx, async tx => {
      await lockCreditCustomer(tx, ctx.tenantId!, customerId);
      const result = await applyCustomerCredit(tx, ctx, dto.titleId, toCents(dto.amount), customerId, 'Crédito de devolução aplicado pela administração');
      await this.audit.record(tx, ctx, { action: 'finance.customer_credit_applied', entity: 'financial_title', entityId: dto.titleId, metadata: { customerId, ...result } });
      return result;
    });
  }
}
@Controller('customers/:customerId/credits')
export class CustomerCreditsController {
  constructor(private readonly svc: CustomerCreditsService) {}
  @Get() @RequirePermissions('customers.view', 'finance.view') get(@CurrentAuth() ctx: AuthContext, @Param('customerId', ParseUUIDPipe) id: string) { return this.svc.get(ctx, id); }
  @Post('apply') @RequirePermissions('finance.manage') apply(@CurrentAuth() ctx: AuthContext, @Param('customerId', ParseUUIDPipe) id: string, @Body() dto: ApplyDto) { return this.svc.apply(ctx, id, dto); }
}
