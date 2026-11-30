import { BadRequestException, Body, Controller, Get, Injectable, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min, MinLength } from 'class-validator';
import { Prisma } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { AuthContext, CurrentAuth, RequirePermissions } from '../common/auth';
import { PrismaService } from '../prisma/prisma.service';
import { boletoPlan, PaymentData, PaymentInput } from './payment';

export class PaymentTermDto {
  @IsString() @MinLength(2) @MaxLength(100) name: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(36) @IsInt({ each: true }) @Min(0, { each: true }) @Max(1095, { each: true }) days: number[];
  @IsOptional() @IsBoolean() active?: boolean;
  @IsOptional() @IsBoolean() sellerAvailable?: boolean;
  @IsOptional() @IsUUID() customerId?: string;
}
class TermQuery { @IsOptional() @IsUUID() customerId?: string; }

export const termAccess = (ctx: AuthContext, customerId?: string) => ({
  tenantId: ctx.tenantId!,
  ...(ctx.permissions.has('company.manage') ? {} : { active: true, sellerAvailable: true }),
  ...(customerId ? { OR: [{ customerId: null }, { customerId }] } : ctx.permissions.has('company.manage') ? {} : { customerId: null }),
});

export function offsetPlan(total: number, offsets: number[], today: string) {
  if (!offsets.length || offsets.some((d, i) => !Number.isInteger(d) || d < 0 || d > 1095 || (i > 0 && d <= offsets[i - 1]))) throw new BadRequestException('Os prazos devem estar em ordem crescente, sem repetição.');
  const split = boletoPlan(total, offsets.length, new Date(`${today}T00:00:00Z`), 1);
  return split.map((p, i) => ({ ...p, due: new Date(Date.parse(`${today}T00:00:00Z`) + offsets[i] * 86400000) }));
}

/** Condição escolhida no servidor: o vendedor não pode adulterar datas/parcelas enviadas pelo navegador. */
export async function resolvePaymentTerm(tx: Prisma.TransactionClient, ctx: AuthContext, dto: PaymentInput & { paymentTermId?: string; customerId: string }, today: string): Promise<(PaymentData & { paymentTermId: string; paymentTermName: string; paymentOffsets: number[] }) | null> {
  if (dto.paymentMethod !== 'BOLETO') return null;
  if (!dto.paymentTermId) {
    const configured = await tx.paymentTerm.count({ where: { tenantId: ctx.tenantId! } });
    if (configured && !ctx.permissions.has('company.manage')) throw new BadRequestException('Selecione uma condição de pagamento autorizada para este cliente.');
    return null;
  }
  const term = await tx.paymentTerm.findFirst({ where: { id: dto.paymentTermId, ...termAccess(ctx, dto.customerId), active: true } });
  if (!term) throw new BadRequestException('Condição inativa, não autorizada ou exclusiva de outro cliente.');
  const plan = offsetPlan(100, term.days, today);
  return { paymentTermId: term.id, paymentTermName: term.name, paymentOffsets: term.days, paymentMethod: 'BOLETO', installmentCount: term.days.length, firstDueDate: plan[0].due, installmentIntervalDays: 30, dueDay: null };
}

@Injectable()
export class PaymentTermsService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}
  list(ctx: AuthContext, customerId?: string) {
    return this.prisma.withContext(ctx, async tx => ({
      configured: !!await tx.paymentTerm.count({ where: { tenantId: ctx.tenantId! } }),
      items: await tx.paymentTerm.findMany({ where: termAccess(ctx, customerId), orderBy: [{ name: 'asc' }, { id: 'asc' }] }),
    }));
  }
  save(ctx: AuthContext, dto: PaymentTermDto, id?: string) {
    offsetPlan(100, dto.days, '2026-01-01');
    if (dto.name.trim().length < 2) throw new BadRequestException('Informe o nome da condição.');
    return this.prisma.withContext(ctx, async tx => {
      if (dto.customerId && !await tx.customer.findFirst({ where: { id: dto.customerId, tenantId: ctx.tenantId! } })) throw new BadRequestException('Cliente inválido.');
      if (id && !await tx.paymentTerm.findFirst({ where: { id, tenantId: ctx.tenantId! } })) throw new BadRequestException('Condição não encontrada.');
      const data = { name: dto.name.trim(), days: dto.days, active: dto.active ?? true, sellerAvailable: dto.sellerAvailable ?? false, customerId: dto.customerId ?? null };
      const row = id ? await tx.paymentTerm.update({ where: { id }, data }) : await tx.paymentTerm.create({ data: { tenantId: ctx.tenantId!, ...data } });
      await this.audit.record(tx, ctx, { action: 'payment_term.saved', entity: 'payment_term', entityId: row.id, metadata: data });
      return row;
    });
  }
}

@Controller('payment-terms')
export class PaymentTermsController {
  constructor(private readonly svc: PaymentTermsService) {}
  @Get() @RequirePermissions('sales.view') list(@CurrentAuth() ctx: AuthContext, @Query() q: TermQuery) { return this.svc.list(ctx, q.customerId); }
  @Post() @RequirePermissions('company.manage') create(@CurrentAuth() ctx: AuthContext, @Body() dto: PaymentTermDto) { return this.svc.save(ctx, dto); }
  @Put(':id') @RequirePermissions('company.manage') save(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: PaymentTermDto) { return this.svc.save(ctx, dto, id); }
}
