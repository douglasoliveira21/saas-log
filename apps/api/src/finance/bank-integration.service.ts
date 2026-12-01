import { BadRequestException, Body, Controller, Get, Injectable, Put } from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsBase64, IsBoolean, IsIn, IsNumber, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';
import type { BankIntegration } from '@prisma/client';
import { AuthContext, CurrentAuth, RequirePermissions } from '../common/auth';
import { AuditService } from '../audit/audit.service';
import { CryptoService } from '../integrations/crypto.service';
import { PrismaService } from '../prisma/prisma.service';

export class BankIntegrationDto {
  @IsIn(['SICOOB']) provider: 'SICOOB';
  @IsIn(['SANDBOX', 'PRODUCTION']) environment: 'SANDBOX' | 'PRODUCTION';
  @IsOptional() @IsString() @MaxLength(120) clientId?: string;
  @IsOptional() @IsString() @MaxLength(300) clientSecret?: string;
  @IsOptional() @IsBase64() @MaxLength(8_000_000) certificateBase64?: string;
  @IsOptional() @IsString() @MaxLength(300) certificatePassword?: string;
  @IsOptional() @IsString() @MaxLength(30) cooperative?: string;
  @IsOptional() @IsString() @MaxLength(30) agency?: string;
  @IsOptional() @IsString() @MaxLength(40) accountNumber?: string;
  @IsOptional() @IsString() @MaxLength(30) wallet?: string;
  @IsOptional() @IsString() @MaxLength(200) pixKey?: string;
  @IsOptional() @IsString() @MaxLength(20) clientNumber?: string;
  @IsOptional() @IsUUID() settlementAccountId?: string;
  @IsOptional() @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }, { message: 'Multa: informe um número (ex.: 2 ou 2,5).' }) @Min(0, { message: 'Multa não pode ser negativa.' }) @Max(10, { message: 'Multa: no máximo 10%. Para clientes pessoa física (CPF) o boleto aplica automaticamente o limite legal de 2%.' }) finePct?: number;
  @IsOptional() @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }, { message: 'Juros: informe um número (ex.: 1 ou 0,5).' }) @Min(0, { message: 'Juros não podem ser negativos.' }) @Max(1, { message: 'Juros de mora: no máximo 1% ao mês (limite legal para cobrança entre empresas e consumidores — Lei da Usura).' }) interestMonthPct?: number;
  @IsOptional() @IsBoolean() boletoWithPix?: boolean;
  @IsOptional() @IsBoolean() useFiscalCertificate?: boolean;
  @IsOptional() @IsBoolean() enabled?: boolean;
}

/** Visão pública da configuração: nunca devolve credencial, só se ela existe. */
export function bankView(row: BankIntegration | null) {
  if (!row) return { configured: false, provider: null, environment: null, enabled: false };
  return {
    configured: true, provider: row.provider, environment: row.environment, enabled: row.enabled, cooperative: row.cooperative, agency: row.agency,
    accountNumber: row.accountNumber, wallet: row.wallet, pixKey: row.pixKey, clientNumber: row.clientNumber, settlementAccountId: row.settlementAccountId,
    finePct: Number(row.finePct), interestMonthPct: Number(row.interestMonthPct), boletoWithPix: row.boletoWithPix, useFiscalCertificate: row.useFiscalCertificate,
    hasClientId: !!row.clientIdEnc, hasClientSecret: !!row.clientSecretEnc, hasCertificate: !!row.certificateEnc,
    webhookRegisteredAt: row.webhookRegisteredAt, pixWebhookAt: row.pixWebhookAt, lastTestAt: row.lastTestAt, lastTestResult: row.lastTestResult,
  };
}

@Injectable()
export class BankIntegrationService {
  constructor(private readonly prisma: PrismaService, private readonly crypto: CryptoService, private readonly audit: AuditService) {}

  get(ctx: AuthContext) {
    return this.prisma.withContext(ctx, async (tx) => bankView(await tx.bankIntegration.findUnique({ where: { tenantId: ctx.tenantId! } })));
  }

  save(ctx: AuthContext, dto: BankIntegrationDto) {
    if (dto.provider !== 'SICOOB') throw new BadRequestException('Provedor bancário não suportado.');
    return this.prisma.withContext(ctx, async (tx) => {
      const current = await tx.bankIntegration.findUnique({ where: { tenantId: ctx.tenantId! } });
      const secret = (name: keyof BankIntegrationDto, value: string | undefined) => value === undefined || value === '' ? undefined : this.crypto.encrypt(ctx.tenantId!, `bank:${name}`, { value });
      if (dto.settlementAccountId && !(await tx.financialAccount.findFirst({ where: { id: dto.settlementAccountId, tenantId: ctx.tenantId!, active: true }, select: { id: true } }))) {
        throw new BadRequestException('Conta financeira de recebimento inválida ou inativa.');
      }
      const clientIdEnc = secret('clientId', dto.clientId?.trim());
      const clientSecretEnc = secret('clientSecret', dto.clientSecret);
      const certificateEnc = secret('certificateBase64', dto.certificateBase64);
      const certificatePasswordEnc = secret('certificatePassword', dto.certificatePassword);
      const opt = <T>(v: T | undefined, fallback: T) => (v === undefined ? fallback : v);
      const data = {
        provider: dto.provider, environment: dto.environment, cooperative: dto.cooperative?.trim() || null, agency: dto.agency?.trim() || null,
        accountNumber: dto.accountNumber?.trim() || null, wallet: dto.wallet?.trim() || null, pixKey: dto.pixKey?.trim() || null,
        clientNumber: dto.clientNumber?.replace(/\D/g, '') || null,
        settlementAccountId: dto.settlementAccountId ?? current?.settlementAccountId ?? null,
        finePct: opt(dto.finePct, current ? Number(current.finePct) : 0), interestMonthPct: opt(dto.interestMonthPct, current ? Number(current.interestMonthPct) : 0),
        boletoWithPix: opt(dto.boletoWithPix, current?.boletoWithPix ?? true), useFiscalCertificate: opt(dto.useFiscalCertificate, current?.useFiscalCertificate ?? true),
        enabled: dto.enabled ?? false, ...(clientIdEnc ? { clientIdEnc } : {}),
        ...(clientSecretEnc ? { clientSecretEnc } : {}), ...(certificateEnc ? { certificateEnc } : {}),
        ...(certificatePasswordEnc ? { certificatePasswordEnc } : {}),
      };
      if (data.enabled) {
        const missing = [
          !(clientIdEnc || current?.clientIdEnc) && 'Client ID', !data.clientNumber && 'número do cliente (beneficiário) no Sicoob',
          !data.accountNumber && 'conta corrente', !data.settlementAccountId && 'conta financeira de recebimento',
        ].filter(Boolean);
        if (missing.length) throw new BadRequestException(`Para ativar, preencha: ${missing.join(', ')}.`);
      }
      const row = current ? await tx.bankIntegration.update({ where: { id: current.id }, data }) : await tx.bankIntegration.create({ data: { tenantId: ctx.tenantId!, ...data } });
      await this.audit.record(tx, ctx, { action: 'finance.bank_integration_saved', entity: 'bank_integration', entityId: row.id, metadata: { provider: dto.provider, environment: dto.environment, enabled: row.enabled, certificateChanged: !!certificateEnc, clientIdChanged: !!clientIdEnc } });
      return bankView(row);
    });
  }
}

/** Ações que dependem do Sicoob (teste e webhooks) ficam no BankChargesService; este controlador só lê e grava a configuração. */
@Controller('finance/bank-integration')
export class BankIntegrationController {
  constructor(private readonly svc: BankIntegrationService) {}
  @Get() @RequirePermissions('finance.view') get(@CurrentAuth() ctx: AuthContext) { return this.svc.get(ctx); }
  @Put() @RequirePermissions('finance.manage') save(@CurrentAuth() ctx: AuthContext, @Body() dto: BankIntegrationDto) { return this.svc.save(ctx, dto); }
}

