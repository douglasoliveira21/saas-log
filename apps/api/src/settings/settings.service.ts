import { BadRequestException, Body, Controller, Get, Injectable, Put } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { AuthContext, CurrentAuth, RequirePermissions } from '../common/auth';
import { PrismaService } from '../prisma/prisma.service';
import { CUTOFF_RE } from '../sales/cutoff';

type Tx = Prisma.TransactionClient;

export type CommissionEvent = 'CONFIRMED' | 'SHIPPED' | 'DELIVERED';

export interface TenantSettings {
  'commission.event': CommissionEvent;
  'sales.maxDiscountPct': number;
  'purchases.approvalLimit': number;
  'finance.paymentApprovalLimit': number;
  'finance.blockAfterDays': number;
  /** HH:MM; vazio = sem horário de corte. */
  'sales.cutoffTime': string;
  'sales.cutoffBusinessDaysOnly': boolean;
  'customers.inactiveAfterDays': number;
  'orders.shippingSlaHours': number;
  'orders.deliverySlaDays': number;
  /** Valor máximo de cada cupom (NFC-e), em R$; acima disso o pedido é dividido em vários cupons. 0 = sem divisão. */
  'fiscal.nfceMaxValue': number;
  /** Exige conferência (leitura de código de barras) sem divergência antes de marcar o pedido como embalado. */
  'warehouse.requireCheck': boolean;
  /** Validade mínima (dias) dos lotes enviados a pedidos de marketplace; 0 = qualquer lote dentro da validade. */
  'lots.marketplaceMinShelfLifeDays': number;
  /** Permite confirmar pedido sem estoque suficiente (o saldo fica negativo). Não vale para marketplace nem produto com lote. */
  'sales.allowNegativeStock': boolean;
}

/** Valores padrão documentados em docs/COMMERCIAL.md. "Recebimento confirmado"/"faturada" dependem de Financeiro/Fiscal. */
export const DEFAULT_SETTINGS: TenantSettings = {
  'commission.event': 'CONFIRMED',
  'sales.maxDiscountPct': 10,
  'purchases.approvalLimit': 5000,
  'finance.paymentApprovalLimit': 10000,
  'finance.blockAfterDays': 0,
  'sales.cutoffTime': '',
  'sales.cutoffBusinessDaysOnly': true,
  'customers.inactiveAfterDays': 60,
  'orders.shippingSlaHours': 24,
  'orders.deliverySlaDays': 7,
  'fiscal.nfceMaxValue': 9999,
  'warehouse.requireCheck': false,
  'lots.marketplaceMinShelfLifeDays': 0,
  'sales.allowNegativeStock': true,
};

function validate(key: string, value: unknown): unknown {
  switch (key) {
    case 'commission.event':
      if (value === 'CONFIRMED' || value === 'SHIPPED' || value === 'DELIVERED') return value;
      throw new BadRequestException('Evento de comissão inválido (disponíveis: pedido aprovado, enviado, entregue).');
    case 'sales.maxDiscountPct':
      if (typeof value === 'number' && value >= 0 && value <= 100) return value;
      throw new BadRequestException('Desconto máximo deve estar entre 0 e 100.');
    case 'purchases.approvalLimit':
    case 'finance.paymentApprovalLimit':
      if (typeof value === 'number' && value >= 0 && value <= 1e9) return value;
      throw new BadRequestException('Limite de aprovação inválido.');
    case 'finance.blockAfterDays':
      if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 365) return value;
      throw new BadRequestException('Dias para bloqueio por inadimplência: de 0 (desligado) a 365.');
    case 'sales.cutoffTime':
      if (value === '' || (typeof value === 'string' && CUTOFF_RE.test(value))) return value;
      throw new BadRequestException('Horário de corte inválido: use HH:MM (ex.: 16:00) ou deixe vazio para desligar.');
    case 'sales.cutoffBusinessDaysOnly':
      if (typeof value === 'boolean') return value;
      throw new BadRequestException('Informe se o corte considera só dias úteis (sim/não).');
    case 'customers.inactiveAfterDays':
      if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 730) return value;
      throw new BadRequestException('Dias sem comprar para considerar o cliente inativo: de 1 a 730.');
    case 'orders.shippingSlaHours':
      if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 720) return value;
      throw new BadRequestException('Prazo de envio deve ser de 1 a 720 horas.');
    case 'orders.deliverySlaDays':
      if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 90) return value;
      throw new BadRequestException('Prazo de entrega deve ser de 1 a 90 dias.');
    case 'fiscal.nfceMaxValue':
      if (typeof value === 'number' && value >= 0 && value <= 1e7) return Math.round(value * 100) / 100;
      throw new BadRequestException('Valor máximo do cupom: informe um valor em reais (0 desliga a divisão).');
    case 'lots.marketplaceMinShelfLifeDays':
      if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 3650) return value;
      throw new BadRequestException('Validade mínima para marketplace: de 0 a 3650 dias.');
    case 'warehouse.requireCheck':
      if (typeof value === 'boolean') return value;
      throw new BadRequestException('Informe se a conferência é obrigatória (sim/não).');
    case 'sales.allowNegativeStock':
      if (typeof value === 'boolean') return value;
      throw new BadRequestException('Informe se a venda com estoque negativo é permitida (sim/não).');
    default:
      throw new BadRequestException(`Configuração desconhecida: ${key}`);
  }
}

@Injectable()
export class SettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async load(tx: Tx, ctx: Pick<AuthContext, 'tenantId'>): Promise<TenantSettings> {
    const rows = await tx.tenantSetting.findMany({ where: { tenantId: ctx.tenantId! } });
    const out: Record<string, unknown> = { ...DEFAULT_SETTINGS };
    for (const r of rows) if (r.key in DEFAULT_SETTINGS) out[r.key] = r.value;
    return out as unknown as TenantSettings;
  }

  get(ctx: AuthContext) {
    return this.prisma.withContext(ctx, (tx) => this.load(tx, ctx));
  }

  update(ctx: AuthContext, patch: Record<string, unknown>) {
    return this.prisma.withContext(ctx, async (tx) => {
      const before = await this.load(tx, ctx);
      for (const [key, raw] of Object.entries(patch)) {
        const value = validate(key, raw);
        await tx.tenantSetting.upsert({
          where: { tenantId_key: { tenantId: ctx.tenantId!, key } },
          create: { tenantId: ctx.tenantId!, key, value: value as Prisma.InputJsonValue },
          update: { value: value as Prisma.InputJsonValue },
        });
      }
      const after = await this.load(tx, ctx);
      await this.audit.record(tx, ctx, { action: 'settings.updated', entity: 'settings', metadata: { before, after } });
      return after;
    });
  }

  /** Numeração sequencial por tenant e tipo, sem lacunas duplicadas (UPSERT atômico). */
  async nextNumber(tx: Tx, ctx: Pick<AuthContext, 'tenantId'>, kind: string): Promise<number> {
    const rows = await tx.$queryRaw<{ last: number }[]>`
      INSERT INTO document_counters (tenant_id, kind, last) VALUES (${ctx.tenantId}::uuid, ${kind}, 1)
      ON CONFLICT (tenant_id, kind) DO UPDATE SET last = document_counters.last + 1
      RETURNING last`;
    return rows[0].last;
  }
}

@Controller('settings')
export class SettingsController {
  constructor(private readonly svc: SettingsService) {}

  @Get() @RequirePermissions('company.view')
  get(@CurrentAuth() ctx: AuthContext) { return this.svc.get(ctx); }

  @Put() @RequirePermissions('company.manage')
  update(@CurrentAuth() ctx: AuthContext, @Body() body: Record<string, unknown>) { return this.svc.update(ctx, body); }
}
