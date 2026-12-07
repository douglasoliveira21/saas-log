import { BadRequestException, Controller, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import { AuthContext, CurrentAuth, RequirePermissions } from '../common/auth';
import { PrismaService } from '../prisma/prisma.service';
import { SalesService } from '../sales/sales.service';
import { BankChargesService } from './bank-charges.service';

/**
 * Boleto e Pix do Sicoob dentro do fluxo de vendas. Quem pode ver o pedido (mesma regra da tela de vendas: o vendedor só vê
 * os próprios) e criar vendas pode emitir a cobrança das parcelas daquele pedido, sem precisar de acesso ao Financeiro.
 */
@Controller('sales/orders/:id')
export class SalesChargesController {
  constructor(private readonly prisma: PrismaService, private readonly sales: SalesService, private readonly charges: BankChargesService) {}

  /** Parcelas do pedido (contas a receber geradas na confirmação). Antes, confere se o usuário enxerga o pedido. */
  private async titles(ctx: AuthContext, orderId: string) {
    await this.sales.get(ctx, orderId);
    return this.prisma.withContext(ctx, (tx) => tx.financialTitle.findMany({ where: { tenantId: ctx.tenantId!, origin: 'SALES_ORDER', originRef: { startsWith: `${orderId}:` } }, orderBy: { installmentNo: 'asc' }, select: { id: true, status: true } }));
  }
  private async ownTitle(ctx: AuthContext, orderId: string, titleId: string) {
    const t = (await this.titles(ctx, orderId)).find((x) => x.id === titleId);
    if (!t) throw new BadRequestException('Parcela não pertence a este pedido.');
    return t;
  }
  private async ownCharge(ctx: AuthContext, orderId: string, chargeId: string) {
    const ids = new Set((await this.titles(ctx, orderId)).map((t) => t.id));
    const c = await this.charges.get(ctx, chargeId);
    if (!ids.has(c.titleId)) throw new NotFoundException('Cobrança não encontrada neste pedido.');
    return c;
  }

  @Get('charges') @RequirePermissions('sales.view')
  async list(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string) {
    const titles = await this.titles(ctx, id);
    const row = await this.prisma.withContext(ctx, (tx) => tx.bankIntegration.findUnique({ where: { tenantId: ctx.tenantId! }, select: { enabled: true, pixKey: true, clientNumber: true } }));
    const all = titles.length ? (await Promise.all(titles.map((t) => this.charges.forTitle(ctx, t.id)))).flat() : [];
    return { enabled: !!row?.enabled, boleto: !!row?.enabled && !!row.clientNumber, pix: !!row?.enabled && !!row.pixKey, charges: all };
  }

  @Post('installments/:titleId/sicoob/boleto') @HttpCode(201) @RequirePermissions('sales.view', 'sales.create')
  async boleto(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Param('titleId', ParseUUIDPipe) titleId: string) {
    await this.ownTitle(ctx, id, titleId);
    return this.charges.issueBoleto(ctx, titleId);
  }

  @Post('installments/:titleId/sicoob/pix') @HttpCode(201) @RequirePermissions('sales.view', 'sales.create')
  async pix(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Param('titleId', ParseUUIDPipe) titleId: string) {
    await this.ownTitle(ctx, id, titleId);
    return this.charges.issuePix(ctx, titleId);
  }

  /** Emite o boleto de todas as parcelas em aberto que ainda não têm boleto ativo. Erros de uma parcela não impedem as outras. */
  @Post('sicoob/boletos') @HttpCode(200) @RequirePermissions('sales.view', 'sales.create')
  async allBoletos(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string) {
    const titles = (await this.titles(ctx, id)).filter((t) => ['OPEN', 'PARTIAL'].includes(t.status));
    const out: { titleId: string; ok: boolean; message?: string }[] = [];
    for (const t of titles) {
      const live = (await this.charges.forTitle(ctx, t.id)).some((c) => c.kind === 'BOLETO' && (c.status === 'ISSUED' || c.status === 'PENDING'));
      if (live) continue;
      try { await this.charges.issueBoleto(ctx, t.id); out.push({ titleId: t.id, ok: true }); }
      catch (e) { out.push({ titleId: t.id, ok: false, message: (e as Error).message }); }
    }
    return { issued: out.filter((x) => x.ok).length, failed: out.filter((x) => !x.ok), total: titles.length };
  }

  @Post('charges/:chargeId/refresh') @HttpCode(200) @RequirePermissions('sales.view')
  async refresh(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Param('chargeId', ParseUUIDPipe) chargeId: string) {
    await this.ownCharge(ctx, id, chargeId);
    return this.charges.refresh(ctx, chargeId);
  }

  @Get('charges/:chargeId/pdf') @RequirePermissions('sales.view')
  async pdf(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Param('chargeId', ParseUUIDPipe) chargeId: string, @Res() res: Response) {
    await this.ownCharge(ctx, id, chargeId);
    const f = await this.charges.pdf(ctx, chargeId);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${f.name}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(f.content);
  }

  @Get('charges/:chargeId/print') @RequirePermissions('sales.view')
  async print(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Param('chargeId', ParseUUIDPipe) chargeId: string) {
    await this.ownCharge(ctx, id, chargeId);
    return this.charges.printData(ctx, chargeId);
  }

  @Get('charges/:chargeId/qr') @RequirePermissions('sales.view')
  async qr(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Param('chargeId', ParseUUIDPipe) chargeId: string, @Res() res: Response) {
    await this.ownCharge(ctx, id, chargeId);
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.send(await this.charges.qr(ctx, chargeId));
  }
}
