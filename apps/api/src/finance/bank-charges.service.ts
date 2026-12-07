import { BadGatewayException, BadRequestException, ConflictException, Controller, Get, HttpCode, Injectable, Logger, NotFoundException, OnApplicationBootstrap, OnModuleDestroy, Param, ParseUUIDPipe, Post, Query, Req, Res } from '@nestjs/common';
import { Prisma, type BankCharge, type BankIntegration } from '@prisma/client';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import * as QRCode from 'qrcode';
import { AuditService } from '../audit/audit.service';
import { AuthContext, CurrentAuth, Public, RequirePermissions } from '../common/auth';
import { fromCents, toCents } from '../commissions/commissions.service';
import { getConfig } from '../config/app.config';
import { CryptoService } from '../integrations/crypto.service';
import { NotificationsService } from '../notify/notifications';
import { PrismaService } from '../prisma/prisma.service';
import { localToday } from '../sales/cutoff';
import { bankView } from './bank-integration.service';
import { FinanceService } from './finance.service';
import { sicoob, SicoobCreds, SicoobError } from './sicoob';

type Tx = Prisma.TransactionClient;
const systemCtx = (tenantId: string) => ({ tenantId, userId: null, membershipId: null, roleKey: 'system', permissions: new Set<string>() }) as unknown as AuthContext;
const digits = (s: string | null | undefined) => (s ?? '').replace(/\D/g, '');
const ymd = (d: Date) => d.toISOString().slice(0, 10);

/** Endereço do webhook desta empresa: o token é uma assinatura (HMAC) — sem ele o pedido é ignorado. */
export function bankWebhookToken(tenantId: string): string {
  return createHmac('sha256', getConfig().credentialsKey).update(`bank-webhook:${tenantId}`).digest('hex').slice(0, 40);
}
export function bankWebhookUrl(tenantId: string): string {
  return `${getConfig().webOrigin.replace(/\/$/, '')}/api/bank-webhooks/sicoob/${tenantId}/${bankWebhookToken(tenantId)}`;
}

export function chargeView(c: BankCharge) {
  return {
    id: c.id, titleId: c.titleId, kind: c.kind, status: c.status, environment: c.environment, amount: Number(c.amount), dueDate: c.dueDate,
    ourNumber: c.ourNumber, digitableLine: c.digitableLine, barcode: c.barcode, txid: c.txid, pixCopyPaste: c.pixCopyPaste, hasPdf: !!c.pdf || (c.kind === 'BOLETO' && !!c.ourNumber),
    paidAmount: c.paidAmount === null ? null : Number(c.paidAmount), paidAt: c.paidAt, bankStatus: c.bankStatus, error: c.error, lastCheckedAt: c.lastCheckedAt, createdAt: c.createdAt,
  };
}

/**
 * Boleto (com QR Code Pix, se ligado) e Pix pelo Sicoob para títulos a receber. Fluxo seguro em três passos: reserva a cobrança no banco
 * de dados (impede emitir duas vezes), chama o Sicoob FORA da transação e grava o resultado. O pagamento é conferido no próprio Sicoob
 * (varredura periódica e aviso do webhook) e baixa o título automaticamente na conta financeira configurada.
 */
@Injectable()
export class BankChargesService {
  private readonly log = new Logger('BankCharges');
  constructor(
    private readonly prisma: PrismaService, private readonly crypto: CryptoService, private readonly audit: AuditService,
    private readonly finance: FinanceService, private readonly notifications: NotificationsService,
  ) {
    NotificationsService.registerAttachments('BANK_CHARGE', async (tenantId, id) => {
      const pdf = await this.pdf(systemCtx(tenantId), id);
      return [{ filename: pdf.name, content: pdf.content, contentType: 'application/pdf' }];
    });
  }

  // ───────────── credenciais ─────────────

  private async integration(tx: Tx, tenantId: string, requireEnabled = true): Promise<BankIntegration> {
    const row = await tx.bankIntegration.findUnique({ where: { tenantId } });
    if (!row) throw new BadRequestException('O banco (Sicoob) ainda não foi configurado: Financeiro → Banco / Sicoob.');
    if (requireEnabled && !row.enabled) throw new BadRequestException('A integração com o Sicoob está desativada: ative em Financeiro → Banco / Sicoob.');
    return row;
  }

  /** Client ID + certificado (o do banco, se enviado; senão o A1 já cadastrado no fiscal). */
  private async creds(tx: Tx, row: BankIntegration): Promise<SicoobCreds> {
    const tenantId = row.tenantId;
    if (!row.clientIdEnc) throw new BadRequestException('Informe o Client ID do aplicativo Sicoob.');
    const clientId = this.crypto.decrypt<{ value: string }>(tenantId, 'bank:clientId', row.clientIdEnc).value;
    if (row.certificateEnc) {
      const pfx = Buffer.from(this.crypto.decrypt<{ value: string }>(tenantId, 'bank:certificateBase64', row.certificateEnc).value, 'base64');
      const passphrase = row.certificatePasswordEnc ? this.crypto.decrypt<{ value: string }>(tenantId, 'bank:certificatePassword', row.certificatePasswordEnc).value : '';
      return { clientId, pfx, passphrase, environment: row.environment as SicoobCreds['environment'] };
    }
    if (row.useFiscalCertificate) {
      const c = await tx.fiscalCertificate.findFirst({ where: { tenantId, status: 'ACTIVE', notAfter: { gt: new Date() } }, orderBy: { createdAt: 'desc' } });
      if (c) {
        const s = this.crypto.decrypt<{ pfx: string; password: string }>(tenantId, `fiscal-cert:${c.id}`, c.pfxEnc);
        return { clientId, pfx: Buffer.from(s.pfx, 'base64'), passphrase: s.password, environment: row.environment as SicoobCreds['environment'] };
      }
    }
    throw new BadRequestException('Falta o certificado digital (A1): envie em Financeiro → Banco / Sicoob ou cadastre/renove o certificado no Fiscal.');
  }

  private async withCreds(ctx: AuthContext) {
    return this.prisma.withContext(ctx, async (tx) => { const row = await this.integration(tx, ctx.tenantId!, false); return { row, creds: await this.creds(tx, row) }; });
  }

  // ───────────── emissão ─────────────

  private async reserve(ctx: AuthContext, titleId: string, kind: 'BOLETO' | 'PIX') {
    return this.prisma.withContext(ctx, async (tx) => {
      const row = await this.integration(tx, ctx.tenantId!);
      if (kind === 'BOLETO' && (!row.clientNumber || !digits(row.accountNumber))) throw new BadRequestException('Configure o número do cliente (beneficiário) e a conta corrente do Sicoob.');
      if (kind === 'PIX' && !row.pixKey) throw new BadRequestException('Configure a chave Pix da conta Sicoob.');
      const t = await tx.financialTitle.findFirst({ where: { id: titleId, tenantId: ctx.tenantId! } });
      if (!t) throw new NotFoundException('Título não encontrado.');
      if (t.direction !== 'RECEIVABLE') throw new BadRequestException('Boleto e Pix só podem ser emitidos para contas a receber.');
      if (!['OPEN', 'PARTIAL'].includes(t.status)) throw new ConflictException(`O título está "${t.status}": não dá para emitir cobrança.`);
      const cents = toCents(t.amount) - toCents(t.paidPrincipal);
      if (cents < 100 && kind === 'BOLETO') throw new BadRequestException('Valor mínimo para boleto: R$ 1,00.');
      if (cents <= 0) throw new BadRequestException('O título não tem saldo em aberto.');
      const cust = t.customerId ? await tx.customer.findFirst({ where: { id: t.customerId, tenantId: ctx.tenantId! } }) : null;
      if (!cust) throw new BadRequestException('O título precisa estar ligado a um cliente cadastrado.');
      const doc = digits(cust.document);
      const missing = [
        ![11, 14].includes(doc.length) && 'CPF/CNPJ',
        ...(kind === 'BOLETO' ? [!cust.street && 'endereço', !cust.district && 'bairro', !cust.city && 'cidade', digits(cust.zipCode).length !== 8 && 'CEP', !cust.state && 'UF'] : []),
      ].filter(Boolean);
      if (missing.length) throw new BadRequestException(`Complete o cadastro do cliente "${cust.name}" antes de emitir: ${missing.join(', ')}.`);
      const charge = await tx.bankCharge.create({
        data: { tenantId: ctx.tenantId!, titleId, kind, environment: row.environment, amount: fromCents(cents), dueDate: t.dueDate, createdById: ctx.userId },
      }).catch((e: unknown) => {
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') throw new ConflictException(`Este título já tem ${kind === 'BOLETO' ? 'um boleto' : 'um Pix'} em aberto. Cancele o atual para emitir outro.`);
        throw e;
      });
      const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: ctx.tenantId! }, select: { name: true } });
      return { row, creds: await this.creds(tx, row), t, cust, doc, cents, charge, tenantName: tenant.name };
    });
  }

  private async fail(ctx: AuthContext, chargeId: string, e: unknown): Promise<never> {
    const msg = (e as Error).message?.slice(0, 500) ?? 'erro desconhecido';
    await this.prisma.withContext(ctx, (tx) => tx.bankCharge.updateMany({ where: { id: chargeId, tenantId: ctx.tenantId! }, data: { status: 'FAILED', error: msg } }));
    if (e instanceof SicoobError) throw e.status >= 400 && e.status < 500 ? new BadRequestException(msg) : new BadGatewayException(msg);
    throw e;
  }

  async issueBoleto(ctx: AuthContext, titleId: string) {
    const r = await this.reserve(ctx, titleId, 'BOLETO');
    const today = localToday();
    const due = ymd(r.t.dueDate) < today ? today : ymd(r.t.dueDate);
    let res; let noPix = false;
    try {
      const input = {
        numeroCliente: Number(r.row.clientNumber), numeroContaCorrente: Number(digits(r.row.accountNumber)),
        seuNumero: `${(r.t.documentRef ?? '').replace(/[^\w-]/g, '').slice(0, 12) || 'T'}-${r.t.installmentNo}`, identificacaoBoletoEmpresa: r.charge.id.replace(/-/g, '').slice(0, 25),
        valor: r.cents / 100, dataEmissao: today, dataVencimento: due, numeroParcela: r.t.installmentNo,
        // a mesma multa para CNPJ e CPF (decisão da empresa; atenção: para consumidor o CDC limita a 2%)
        multaPct: Number(r.row.finePct), jurosMesPct: Number(r.row.interestMonthPct), comPix: r.row.boletoWithPix,
        mensagens: [`Ref.: ${r.t.description}`.slice(0, 40), ...(Number(r.row.finePct) > 0 ? [`Após o vencimento, multa de ${Number(r.row.finePct)}%`] : []), ...(Number(r.row.interestMonthPct) > 0 ? [`e juros de ${Number(r.row.interestMonthPct)}% ao mês`] : [])],
        pagador: { numeroCpfCnpj: r.doc, nome: r.cust.name, endereco: `${r.cust.street ?? ''}${r.cust.number ? `, ${r.cust.number}` : ''}`, bairro: r.cust.district ?? '', cidade: r.cust.city ?? '', cep: digits(r.cust.zipCode), uf: (r.cust.state ?? '').toUpperCase(), email: r.cust.email ?? undefined },
      };
      try { res = await sicoob.createBoleto(r.creds, input); }
      catch (e) {
        // conta sem Pix no boleto ("Beneficiário não habilitado para utilizar o Pix"): emite o boleto normal, sem QR Code
        if (!(input.comPix && e instanceof SicoobError && e.status === 400 && /pix/i.test(e.message) && /habilitad|permitid/i.test(e.message))) throw e;
        res = await sicoob.createBoleto(r.creds, { ...input, comPix: false });
        noPix = true;
      }
    } catch (e) { return this.fail(ctx, r.charge.id, e); }
    const queued = await this.prisma.withContext(ctx, async (tx) => {
      await tx.bankCharge.update({
        where: { id: r.charge.id },
        data: { status: 'ISSUED', ourNumber: res.nossoNumero, digitableLine: res.linhaDigitavel, barcode: res.codigoBarras, pixCopyPaste: res.qrCode || null, pdf: res.pdfBoleto ? new Uint8Array(Buffer.from(res.pdfBoleto, 'base64')) : null, dueDate: new Date(`${due}T00:00:00Z`), bankStatus: res.situacaoBoleto ?? 'Em Aberto', lastCheckedAt: new Date(), ...(noPix ? { error: 'Emitido sem QR Code Pix: a conta no Sicoob não está habilitada para Pix no boleto (peça à cooperativa para habilitar ou desmarque a opção na configuração).' } : {}) },
      });
      await this.audit.record(tx, ctx, { action: 'finance.boleto_issued', entity: 'financial_title', entityId: titleId, metadata: { chargeId: r.charge.id, ourNumber: res.nossoNumero, amount: r.cents / 100, due } });
      return this.notifications.onBoletoIssued(tx, ctx.tenantId!, r.charge.id);
    });
    if (queued && process.env.NODE_ENV !== 'test') void this.notifications.dispatchTenant(ctx.tenantId!).catch((e: unknown) => this.log.warn(`e-mail do boleto: ${(e as Error).message}`));
    return this.get(ctx, r.charge.id);
  }

  async issuePix(ctx: AuthContext, titleId: string) {
    const r = await this.reserve(ctx, titleId, 'PIX');
    // validade: até o fim do dia do vencimento (mín. 1 h, máx. 30 dias)
    const end = new Date(`${ymd(r.t.dueDate)}T23:59:59-03:00`).getTime();
    const expiracao = Math.min(Math.max(Math.round((end - Date.now()) / 1000), 3600), 30 * 86_400);
    let res;
    try {
      res = await sicoob.createPix(r.creds, {
        chave: r.row.pixKey!, valor: r.cents / 100, expiracaoSeg: expiracao,
        devedor: r.doc.length === 14 ? { cnpj: r.doc, nome: r.cust.name.slice(0, 200) } : { cpf: r.doc, nome: r.cust.name.slice(0, 200) },
        solicitacao: `${r.tenantName}: ${r.t.description}`,
      });
    } catch (e) { return this.fail(ctx, r.charge.id, e); }
    await this.prisma.withContext(ctx, async (tx) => {
      await tx.bankCharge.update({ where: { id: r.charge.id }, data: { status: 'ISSUED', txid: res.txid, pixCopyPaste: res.copiaECola, bankStatus: res.status, lastCheckedAt: new Date(), dueDate: new Date(Date.now() + expiracao * 1000) } });
      await this.audit.record(tx, ctx, { action: 'finance.pix_issued', entity: 'financial_title', entityId: titleId, metadata: { chargeId: r.charge.id, txid: res.txid, amount: r.cents / 100 } });
    });
    return this.get(ctx, r.charge.id);
  }

  // ───────────── consulta e baixa ─────────────

  /** Confere no Sicoob e, se pago, baixa o título. Seguro para chamar várias vezes. */
  async refresh(ctx: AuthContext, chargeId: string) {
    const c = await this.prisma.withContext(ctx, (tx) => tx.bankCharge.findFirst({ where: { id: chargeId, tenantId: ctx.tenantId! } }));
    if (!c) throw new NotFoundException('Cobrança não encontrada.');
    if (c.status !== 'ISSUED') return chargeView(c);
    const { row, creds } = await this.withCreds(ctx);
    let paid: { amount: number; at: Date } | null = null; let bankStatus = c.bankStatus; let cancelled = false;
    if (c.kind === 'BOLETO') {
      const b = await sicoob.getBoleto(creds, Number(row.clientNumber), c.ourNumber!);
      bankStatus = b?.situacaoBoleto ?? bankStatus;
      const s = (b?.situacaoBoleto ?? '').toLowerCase();
      if (/liquidad|pago|quitad/.test(s)) {
        const h = (b?.listaHistorico ?? []).find((x) => /liquida/i.test(x.descricaoHistorico));
        paid = { amount: Number(c.amount), at: h?.dataHistorico ? new Date(`${h.dataHistorico}T12:00:00Z`) : new Date() };
      } else if (/baixad/.test(s)) cancelled = true;
    } else {
      const p = await sicoob.getPix(creds, c.txid!);
      bankStatus = p?.status ?? bankStatus;
      if (p?.status === 'CONCLUIDA' && p.pix?.length) paid = { amount: p.pix.reduce((s, x) => s + Number(x.valor), 0), at: new Date(p.pix[0].horario) };
      else if (p?.status && /REMOVIDA/.test(p.status)) cancelled = true;
    }
    if (paid) return this.markPaid(ctx, c, row, paid, bankStatus);
    const updated = await this.prisma.withContext(ctx, (tx) => tx.bankCharge.update({ where: { id: c.id }, data: { bankStatus, lastCheckedAt: new Date(), ...(cancelled ? { status: 'CANCELLED' } : {}) } }));
    return chargeView(updated);
  }

  private async markPaid(ctx: AuthContext, c: BankCharge, row: BankIntegration, paid: { amount: number; at: Date }, bankStatus: string | null) {
    // baixa do título (se ainda houver saldo): o que passar do saldo entra como juros/multa
    let settlementId: string | null = null; let note: string | null = null;
    const t = await this.prisma.withContext(ctx, (tx) => tx.financialTitle.findFirst({ where: { id: c.titleId, tenantId: ctx.tenantId! }, select: { status: true, amount: true, paidPrincipal: true } }));
    const outstanding = t ? toCents(t.amount) - toCents(t.paidPrincipal) : 0;
    if (t && ['OPEN', 'PARTIAL'].includes(t.status) && outstanding > 0 && row.settlementAccountId) {
      const cents = Math.round(paid.amount * 100);
      const interest = Math.max(0, cents - outstanding);
      try {
        const s = await this.finance.settle(ctx, c.titleId, { accountId: row.settlementAccountId, amount: cents / 100, interest: interest / 100, paidAt: paid.at.toISOString(), note: `${c.kind === 'BOLETO' ? `Boleto ${c.ourNumber}` : `Pix ${c.txid}`} pago (Sicoob)` });
        settlementId = s.settlementId;
      } catch (e) { note = `Pago no banco, mas a baixa automática falhou: ${(e as Error).message}`.slice(0, 500); }
    } else if (!row.settlementAccountId) note = 'Pago no banco; defina a conta financeira de recebimento para a baixa automática.';
    else note = 'Pago no banco; o título já estava baixado.';
    const updated = await this.prisma.withContext(ctx, async (tx) => {
      const u = await tx.bankCharge.update({ where: { id: c.id }, data: { status: 'PAID', paidAmount: paid.amount, paidAt: paid.at, settlementId, bankStatus, error: note, lastCheckedAt: new Date() } });
      await this.audit.record(tx, ctx, { action: 'finance.bank_charge_paid', entity: 'financial_title', entityId: c.titleId, metadata: { chargeId: c.id, kind: c.kind, amount: paid.amount, settlementId } });
      // o outro meio (boleto x Pix) do mesmo título deixa de valer no sistema
      return u;
    });
    return chargeView(updated);
  }

  /** Varredura de uma empresa: confere cobranças em aberto (as mais antigas primeiro). */
  async refreshTenant(tenantId: string, opts: { force?: boolean; limit?: number } = {}) {
    const ctx = systemCtx(tenantId);
    const since = new Date(Date.now() - (opts.force ? 0 : 10 * 60_000));
    const open = await this.prisma.withContext(ctx, (tx) => tx.bankCharge.findMany({ where: { tenantId, status: 'ISSUED', OR: [{ lastCheckedAt: null }, { lastCheckedAt: { lte: since } }] }, orderBy: { lastCheckedAt: 'asc' }, take: opts.limit ?? 50, select: { id: true } }));
    let paid = 0;
    for (const { id } of open) {
      try { if ((await this.refresh(ctx, id)).status === 'PAID') paid++; } catch (e) { this.log.warn(`cobrança ${id}: ${(e as Error).message}`); }
    }
    return { checked: open.length, paid };
  }

  async cancel(ctx: AuthContext, chargeId: string) {
    const c = await this.prisma.withContext(ctx, (tx) => tx.bankCharge.findFirst({ where: { id: chargeId, tenantId: ctx.tenantId! } }));
    if (!c) throw new NotFoundException('Cobrança não encontrada.');
    if (c.status === 'PAID') throw new ConflictException('Cobrança já paga: estorne a baixa no financeiro se necessário.');
    if (c.status === 'ISSUED') {
      const { row, creds } = await this.withCreds(ctx);
      try {
        if (c.kind === 'BOLETO') await sicoob.cancelBoleto(creds, Number(row.clientNumber), c.ourNumber!);
        // Pix imediato expira sozinho; não há cobrança a "baixar" no banco
      } catch (e) {
        const msg = (e as Error).message;
        throw e instanceof SicoobError && e.status < 500 ? new BadRequestException(msg) : new BadGatewayException(msg);
      }
    }
    return this.prisma.withContext(ctx, async (tx) => {
      const u = await tx.bankCharge.update({ where: { id: c.id }, data: { status: 'CANCELLED' } });
      await this.audit.record(tx, ctx, { action: 'finance.bank_charge_cancelled', entity: 'financial_title', entityId: c.titleId, metadata: { chargeId: c.id, kind: c.kind, ourNumber: c.ourNumber, txid: c.txid } });
      return chargeView(u);
    });
  }

  // ───────────── leitura ─────────────

  async get(ctx: AuthContext, id: string) {
    const c = await this.prisma.withContext(ctx, (tx) => tx.bankCharge.findFirst({ where: { id, tenantId: ctx.tenantId! } }));
    if (!c) throw new NotFoundException('Cobrança não encontrada.');
    return chargeView(c);
  }

  async forTitle(ctx: AuthContext, titleId: string) {
    const rows = await this.prisma.withContext(ctx, (tx) => tx.bankCharge.findMany({ where: { tenantId: ctx.tenantId!, titleId }, orderBy: { createdAt: 'desc' }, take: 20 }));
    return rows.map(chargeView);
  }

  /** Cobranças ativas de vários títulos (para a lista de contas a receber). */
  async summary(ctx: AuthContext, titleIds: string[]) {
    const rows = await this.prisma.withContext(ctx, (tx) => tx.bankCharge.findMany({ where: { tenantId: ctx.tenantId!, titleId: { in: titleIds.slice(0, 200) }, status: { in: ['ISSUED', 'PAID'] } }, orderBy: { createdAt: 'desc' }, select: { id: true, titleId: true, kind: true, status: true } }));
    return rows;
  }

  async pdf(ctx: AuthContext, id: string): Promise<{ content: Buffer; name: string }> {
    const c = await this.prisma.withContext(ctx, (tx) => tx.bankCharge.findFirst({ where: { id, tenantId: ctx.tenantId! } }));
    if (!c || c.kind !== 'BOLETO' || !c.ourNumber) throw new NotFoundException('Boleto não encontrado.');
    const name = `boleto-${c.ourNumber}.pdf`;
    if (c.pdf) return { content: Buffer.from(c.pdf), name };
    const { row, creds } = await this.withCreds(ctx);
    const pdf = await sicoob.boletoPdf(creds, Number(row.clientNumber), c.ourNumber);
    if (!pdf) throw new NotFoundException('O Sicoob não devolveu o PDF deste boleto.');
    await this.prisma.withContext(ctx, (tx) => tx.bankCharge.update({ where: { id: c.id }, data: { pdf: new Uint8Array(pdf) } }));
    return { content: pdf, name };
  }

  /**
   * Dados para o sistema montar o boleto no layout do Sicoob com o "Comprovante de entrega" destacável (o PDF da API do Sicoob não traz).
   * Linha digitável e código de barras são os devolvidos pelo Sicoob na emissão: nada aqui é recalculado.
   */
  async printData(ctx: AuthContext, id: string) {
    return this.prisma.withContext(ctx, async (tx) => {
      const c = await tx.bankCharge.findFirst({ where: { id, tenantId: ctx.tenantId! } });
      if (!c || c.kind !== 'BOLETO' || !c.ourNumber || !c.digitableLine || !c.barcode) throw new NotFoundException('Boleto não encontrado ou ainda não emitido.');
      const t = await tx.financialTitle.findFirstOrThrow({ where: { id: c.titleId, tenantId: ctx.tenantId! } });
      const cust = t.customerId ? await tx.customer.findFirst({ where: { id: t.customerId, tenantId: ctx.tenantId! } }) : null;
      const row = await tx.bankIntegration.findUnique({ where: { tenantId: ctx.tenantId! } });
      const orderId = t.origin === 'SALES_ORDER' ? t.originRef?.split(':')[0] : undefined;
      const order = orderId ? await tx.salesOrder.findFirst({ where: { id: orderId, tenantId: ctx.tenantId! }, select: { number: true, warehouseId: true } }) : null;
      const wh = order ? await tx.warehouse.findFirst({ where: { id: order.warehouseId, tenantId: ctx.tenantId! }, select: { establishmentId: true } }) : null;
      const est = (wh?.establishmentId ? await tx.establishment.findFirst({ where: { id: wh.establishmentId, tenantId: ctx.tenantId! }, include: { company: true } }) : null)
        ?? await tx.establishment.findFirst({ where: { tenantId: ctx.tenantId! }, orderBy: { createdAt: 'asc' }, include: { company: true } });
      const line = (parts: (string | null | undefined)[]) => parts.filter(Boolean).join(', ');
      const fine = Number(row?.finePct ?? 0); const interest = Number(row?.interestMonthPct ?? 0);
      return {
        bank: { code: '756-0', name: 'SICOOB' },
        beneficiary: {
          name: est?.company.legalName ?? '', document: est?.cnpj ?? est?.company.cnpj ?? '',
          address: est ? `${line([est.street, est.number])}${est.zipCode ? `, CEP ${est.zipCode}` : ''}${est.district ? ` - ${est.district}` : ''}${est.city ? ` - ${est.city}${est.state ? `, ${est.state}` : ''}` : ''}` : '',
          agency: row?.cooperative ?? row?.agency ?? '', code: row?.clientNumber ?? '',
        },
        payer: {
          name: cust?.name ?? '', document: cust?.document ?? '',
          street: line([cust?.street, cust?.number]), district: cust?.district ?? '', city: cust?.city ?? '', state: cust?.state ?? '', zipCode: cust?.zipCode ?? '',
        },
        ourNumber: c.ourNumber, documentNumber: `${(t.documentRef ?? '').replace(/[^\w-]/g, '').slice(0, 12) || 'T'}-${t.installmentNo}`,
        orderNumber: order?.number ?? null, installment: `${t.installmentNo}/${t.installmentTotal}`, description: t.description,
        amount: Number(c.amount), dueDate: c.dueDate, issuedAt: c.createdAt, digitableLine: c.digitableLine, barcode: c.barcode,
        hasPix: !!c.pixCopyPaste, environment: c.environment, status: c.status,
        instructions: [
          ...(fine > 0 ? [`Após o vencimento cobrar multa de ${fine}%`] : []),
          ...(interest > 0 ? [`Após o vencimento cobrar juros de mora de ${interest}% ao mês`] : []),
        ],
      };
    });
  }

  async qr(ctx: AuthContext, id: string): Promise<Buffer> {
    const c = await this.prisma.withContext(ctx, (tx) => tx.bankCharge.findFirst({ where: { id, tenantId: ctx.tenantId! }, select: { pixCopyPaste: true } }));
    if (!c?.pixCopyPaste) throw new NotFoundException('Esta cobrança não tem QR Code Pix.');
    return QRCode.toBuffer(c.pixCopyPaste, { type: 'png', margin: 1, width: 320, errorCorrectionLevel: 'M' });
  }

  // ───────────── configuração que depende do banco ─────────────

  async test(ctx: AuthContext) {
    const { row, creds } = await this.withCreds(ctx);
    const r = await sicoob.test(creds);
    const result = `Cobrança: ${r.boleto === 'ok' ? 'conectado' : r.boleto} | Pix: ${r.pix === 'ok' ? 'conectado' : r.pix}`.slice(0, 1000);
    const updated = await this.prisma.withContext(ctx, async (tx) => {
      const u = await tx.bankIntegration.update({ where: { id: row.id }, data: { lastTestAt: new Date(), lastTestResult: result } });
      await this.audit.record(tx, ctx, { action: 'finance.bank_integration_tested', entity: 'bank_integration', entityId: row.id, metadata: { boletoOk: r.boleto === 'ok', pixOk: r.pix === 'ok' } });
      return u;
    });
    return { ...r, config: bankView(updated) };
  }

  /** Cadastra no Sicoob o aviso de pagamento (boleto) e o webhook Pix. Se falhar, a varredura a cada 10 min continua dando baixa. */
  async registerWebhooks(ctx: AuthContext) {
    const { row, creds } = await this.withCreds(ctx);
    const url = bankWebhookUrl(ctx.tenantId!);
    const out: { boleto: string; pix: string } = { boleto: 'ok', pix: 'ok' };
    let boletoId: string | null = null;
    let boletoAlready = false;
    try { boletoId = await sicoob.registerBoletoWebhook(creds, url); } catch (e) {
      const msg = (e as Error).message;
      // O Sicoob aceita um único aviso de boleto por cliente/tipo/período e recusa um segundo cadastro com 400.
      // A URL é fixa por empresa, então se este sistema já tinha cadastrado o aviso, ele continua valendo.
      if (/j[áa] existe um webhook cadastrado/i.test(msg)) {
        if (row.webhookRegisteredAt) boletoAlready = true;
        else out.boleto = 'o Sicoob já tem um aviso de pagamento de boleto cadastrado para esta conta, mas não por este sistema (por exemplo, por outro ERP). Peça ao Sicoob ou ao sistema anterior para removê-lo e cadastre de novo; até lá, a conferência a cada 10 minutos continua dando baixa nos boletos pagos.';
      } else out.boleto = msg;
    }
    if (row.pixKey) { try { await sicoob.registerPixWebhook(creds, row.pixKey, url); } catch (e) { out.pix = (e as Error).message; } } else out.pix = 'sem chave Pix configurada';
    const updated = await this.prisma.withContext(ctx, async (tx) => {
      const u = await tx.bankIntegration.update({ where: { id: row.id }, data: { ...(out.boleto === 'ok' && !boletoAlready ? { webhookRegisteredAt: new Date(), boletoWebhookId: boletoId } : {}), ...(out.pix === 'ok' ? { pixWebhookAt: new Date() } : {}) } });
      await this.audit.record(tx, ctx, { action: 'finance.bank_webhooks_registered', entity: 'bank_integration', entityId: row.id, metadata: { boletoOk: out.boleto === 'ok', pixOk: out.pix === 'ok' } });
      return u;
    });
    return { ...out, config: bankView(updated) };
  }
}

/** Varredura a cada 10 minutos das cobranças em aberto (desligada em testes e com WORKER_ENABLED=false). */
@Injectable()
export class BankChargesWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger('BankChargesWorker');
  private timer?: NodeJS.Timeout; private running = false;
  constructor(private readonly prisma: PrismaService, private readonly svc: BankChargesService) {}
  onApplicationBootstrap() {
    if (process.env.NODE_ENV === 'test' || !getConfig().workerEnabled) return;
    this.timer = setInterval(() => void this.tick().catch((e) => this.log.error(e)), 10 * 60_000);
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }
  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const rows = await this.prisma.$queryRaw<{ tenant_id: string }[]>`SELECT tenant_id FROM list_bank_charge_tenants()`;
      for (const { tenant_id } of rows) await this.svc.refreshTenant(tenant_id).catch((e) => this.log.error(`tenant ${tenant_id}: ${(e as Error).message}`));
    } finally { this.running = false; }
  }
}

@Controller('finance')
export class BankChargesController {
  constructor(private readonly svc: BankChargesService) {}

  @Post('bank-integration/test') @HttpCode(200) @RequirePermissions('finance.manage')
  test(@CurrentAuth() ctx: AuthContext) { return this.svc.test(ctx); }

  @Post('bank-integration/webhooks') @HttpCode(200) @RequirePermissions('finance.manage')
  webhooks(@CurrentAuth() ctx: AuthContext) { return this.svc.registerWebhooks(ctx); }

  @Get('titles/:id/charges') @RequirePermissions('finance.view')
  forTitle(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.svc.forTitle(ctx, id); }

  @Get('charges/summary') @RequirePermissions('finance.view')
  summary(@CurrentAuth() ctx: AuthContext, @Query('titles') titles?: string) {
    const ids = (titles ?? '').split(',').filter((x) => /^[0-9a-f-]{36}$/i.test(x));
    return this.svc.summary(ctx, ids);
  }

  @Post('titles/:id/boleto') @HttpCode(201) @RequirePermissions('finance.manage')
  boleto(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.svc.issueBoleto(ctx, id); }

  @Post('titles/:id/pix') @HttpCode(201) @RequirePermissions('finance.manage')
  pix(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.svc.issuePix(ctx, id); }

  @Get('charges/:id') @RequirePermissions('finance.view')
  get(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.svc.get(ctx, id); }

  @Post('charges/:id/refresh') @HttpCode(200) @RequirePermissions('finance.view')
  refresh(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.svc.refresh(ctx, id); }

  @Post('charges/:id/cancel') @HttpCode(200) @RequirePermissions('finance.manage')
  cancel(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.svc.cancel(ctx, id); }

  @Get('charges/:id/pdf') @RequirePermissions('finance.view')
  async pdf(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Res() res: Response) {
    const f = await this.svc.pdf(ctx, id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${f.name}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(f.content);
  }

  @Get('charges/:id/print') @RequirePermissions('finance.view')
  print(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.svc.printData(ctx, id); }

  @Get('charges/:id/qr') @RequirePermissions('finance.view')
  async qr(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Res() res: Response) {
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.send(await this.svc.qr(ctx, id));
  }
}

/**
 * Aviso de pagamento do Sicoob (boleto e Pix; o Pix acrescenta "/pix" ao endereço). Nada do corpo é usado como verdade:
 * o aviso só dispara a conferência das cobranças desta empresa no próprio Sicoob. Endereço inválido → 404 sem detalhes.
 */
@Controller('bank-webhooks/sicoob')
export class BankWebhooksController {
  private readonly log = new Logger('BankWebhooks');
  constructor(private readonly svc: BankChargesService) {}

  private handle(tenantId: string, token: string, res: Response) {
    const want = Buffer.from(bankWebhookToken(tenantId)); const got = Buffer.from(token);
    if (!/^[0-9a-f-]{36}$/i.test(tenantId) || got.length !== want.length || !timingSafeEqual(got, want)) throw new NotFoundException();
    res.status(200).json({ ok: true });
    if (process.env.NODE_ENV !== 'test') void this.svc.refreshTenant(tenantId, { force: true }).catch((e: unknown) => this.log.warn(`webhook ${tenantId}: ${(e as Error).message}`));
    else void this.svc.refreshTenant(tenantId, { force: true }).catch(() => undefined);
  }

  @Public() @Post(':tenantId/:token') @HttpCode(200)
  boleto(@Param('tenantId') tenantId: string, @Param('token') token: string, @Req() _req: Request, @Res() res: Response) { this.handle(tenantId, token, res); }

  @Public() @Post(':tenantId/:token/pix') @HttpCode(200)
  pix(@Param('tenantId') tenantId: string, @Param('token') token: string, @Req() _req: Request, @Res() res: Response) { this.handle(tenantId, token, res); }
}
