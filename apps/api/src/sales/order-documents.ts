import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Res } from '@nestjs/common';
import { Response } from 'express';
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsBase64, IsIn, IsString, IsUUID, MaxLength } from 'class-validator';
import { AuditService } from '../audit/audit.service';
import { AuthContext, CurrentAuth, RequirePermissions } from '../common/auth';
import { FiscalOutgoingService } from '../fiscal/fiscal-outgoing.service';
import { PrismaService } from '../prisma/prisma.service';
import { SalesService } from './sales.service';

class BatchDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100) @ArrayUnique() @IsUUID('all', { each: true }) orderIds: string[];
  @IsIn(['PREPARE', 'TRANSMIT']) action: 'PREPARE' | 'TRANSMIT';
}
class BoletoDto { @IsString() @IsBase64() @MaxLength(5_500_000) contentBase64: string; }

@Controller('sales')
export class OrderDocumentsController {
  constructor(private readonly prisma: PrismaService, private readonly sales: SalesService, private readonly fiscal: FiscalOutgoingService, private readonly audit: AuditService) {}

  @Post('batch-fiscal') @HttpCode(200) @RequirePermissions('sales.view', 'fiscal.emit')
  async batch(@CurrentAuth() ctx: AuthContext, @Body() dto: BatchDto) {
    const results: { id: string; ok: boolean; message: string }[] = [];
    for (const id of dto.orderIds) {
      try {
        const order = await this.sales.get(ctx, id);
        if (order.fiscalDocType === 'NONE') throw new BadRequestException('Escolha NF-e ou NFC-e na venda antes de emitir.');
        const prepared = await this.fiscal.prepare(ctx, { salesOrderId: id, model: order.fiscalDocType === 'NFCE' ? '65' : '55' });
        if (dto.action === 'TRANSMIT') {
          for (const docId of prepared.ids ?? [prepared.id]) {
            const doc = await this.fiscal.get(ctx, docId);
            if (doc.status !== 'AUTHORIZED') await this.fiscal.transmit(ctx, docId);
            const after = await this.fiscal.get(ctx, docId);
            if (after.status !== 'AUTHORIZED') throw new BadRequestException(`Documento ${after.number ?? docId}: ${after.status}. Consulte as pendências no Fiscal.`);
          }
        }
        results.push({ id, ok: true, message: dto.action === 'PREPARE' ? 'Documento preparado. Confira as pendências antes de transmitir.' : 'Documento autorizado.' });
      } catch (e) {
        const response = typeof (e as { getResponse?: unknown }).getResponse === 'function' ? (e as BadRequestException).getResponse() : null;
        const message = typeof response === 'object' && response && 'message' in response ? String(response.message) : (e as Error).message;
        results.push({ id, ok: false, message });
      }
    }
    return { results, succeeded: results.filter(r => r.ok).length, failed: results.filter(r => !r.ok).length };
  }

  @Get('orders/:id/delivery-proofs') @RequirePermissions('sales.view')
  async proofs(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string) {
    await this.sales.get(ctx, id);
    return this.prisma.withContext(ctx, tx => tx.deliveryStop.findMany({ where: { tenantId: ctx.tenantId!, salesOrderId: id }, select: { id: true, status: true, deliveredAt: true, receiverName: true, notes: true, failureReason: true, proofs: { select: { id: true, kind: true, createdAt: true } } }, orderBy: { createdAt: 'desc' } }));
  }
  @Get('orders/:id/delivery-proofs/:proofId') @RequirePermissions('sales.view')
  async proof(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Param('proofId', ParseUUIDPipe) proofId: string, @Res() res: Response) {
    await this.sales.get(ctx, id);
    const proof = await this.prisma.withContext(ctx, tx => tx.deliveryProof.findFirst({ where: { id: proofId, tenantId: ctx.tenantId!, stop: { salesOrderId: id } } }));
    if (!proof) throw new BadRequestException('Comprovante não encontrado.');
    res.setHeader('Content-Type', proof.contentType); res.setHeader('Cache-Control', 'private, no-store'); res.setHeader('X-Content-Type-Options', 'nosniff'); res.send(Buffer.from(proof.content));
  }

  private async title(ctx: AuthContext, orderId: string, titleId: string) {
    await this.sales.get(ctx, orderId);
    return this.prisma.withContext(ctx, async tx => {
      const title = await tx.financialTitle.findFirst({ where: { id: titleId, tenantId: ctx.tenantId!, origin: 'SALES_ORDER', originRef: { startsWith: `${orderId}:` } } });
      if (!title) throw new BadRequestException('Parcela não pertence à venda.');
      return title;
    });
  }
  @Put('orders/:id/installments/:titleId/boleto') @RequirePermissions('sales.view', 'finance.manage')
  async attach(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Param('titleId', ParseUUIDPipe) titleId: string, @Body() dto: BoletoDto) {
    const title = await this.title(ctx, id, titleId);
    if (!['OPEN', 'PARTIAL'].includes(title.status)) throw new BadRequestException('Anexe o boleto somente a uma parcela em aberto.');
    const content = Buffer.from(dto.contentBase64, 'base64');
    if (content.length > 4_000_000 || content.subarray(0, 5).toString() !== '%PDF-') throw new BadRequestException('Envie o PDF do boleto emitido pelo banco (máximo 4 MB).');
    return this.prisma.withContext(ctx, async tx => {
      await tx.titleBoletoFile.upsert({ where: { tenantId_titleId: { tenantId: ctx.tenantId!, titleId } }, create: { tenantId: ctx.tenantId!, titleId, content }, update: { content } });
      await this.audit.record(tx, ctx, { action: 'finance.boleto_attached', entity: 'financial_title', entityId: titleId, metadata: { orderId: id } });
      return { titleId };
    });
  }
  @Delete('orders/:id/installments/:titleId/boleto') @RequirePermissions('sales.view', 'finance.manage')
  async remove(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Param('titleId', ParseUUIDPipe) titleId: string) {
    await this.title(ctx, id, titleId);
    return this.prisma.withContext(ctx, async tx => {
      await tx.titleBoletoFile.deleteMany({ where: { tenantId: ctx.tenantId!, titleId } });
      await this.audit.record(tx, ctx, { action: 'finance.boleto_detached', entity: 'financial_title', entityId: titleId, metadata: { orderId: id } });
      return { titleId };
    });
  }
  @Get('orders/:id/installments/:titleId/boleto') @RequirePermissions('sales.view')
  async boleto(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Param('titleId', ParseUUIDPipe) titleId: string, @Res() res: Response) {
    const title = await this.title(ctx, id, titleId);
    if (!['OPEN', 'PARTIAL'].includes(title.status)) throw new BadRequestException('Parcela quitada ou cancelada: o boleto não está disponível para pagamento.');
    const file = await this.prisma.withContext(ctx, tx => tx.titleBoletoFile.findUnique({ where: { tenantId_titleId: { tenantId: ctx.tenantId!, titleId } } }));
    if (!file) throw new BadRequestException('Boleto bancário ainda não anexado à parcela.');
    res.setHeader('Content-Type', 'application/pdf'); res.setHeader('Content-Disposition', 'inline; filename="boleto.pdf"'); res.setHeader('Cache-Control', 'private, no-store'); res.setHeader('X-Content-Type-Options', 'nosniff'); res.send(Buffer.from(file.content));
  }
}
