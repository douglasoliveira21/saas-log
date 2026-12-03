/**
 * Exclui DEFINITIVAMENTE pedidos de teste que não têm nota em produção. Faça backup do banco antes.
 *
 *   npx tsx scripts/sales-cleanup-delete.ts            (SIMULA: não apaga nada)
 *   npx tsx scripts/sales-cleanup-delete.ts --apply    (apaga)
 *   ... --keep-notes     (apaga também pedidos com nota em produção cancelada/não autorizada: a nota e o XML
 *                         continuam no Fiscal, apenas desvinculados do pedido)
 *
 * Variáveis opcionais: ORDERS (padrão "1-12,14,16"); MIGRATION_TENANT (padrão GEBER).
 * Um pedido é PULADO se tiver nota em produção, boleto/Pix ativo, dinheiro baixado, negociação, crédito de cliente,
 * comissão paga, vínculo de marketplace ou se ainda estiver em andamento.
 * Ficam preservados o histórico de estoque (e portanto os saldos), a auditoria e a numeração de pedidos e notas.
 */
import { PrismaClient } from '@prisma/client';
import { loadEnv } from '../src/config/app.config';

loadEnv();

const apply = process.argv.includes('--apply');
const keepNotes = process.argv.includes('--keep-notes');
// nota autorizada e não cancelada, ou ainda em transmissão, sempre segura o pedido
const SETTLED = ['CANCELLED', 'REJECTED', 'READY_TO_TRANSMIT', 'PENDING_VALIDATION', 'DRAFT'];
const numbers = (process.env.ORDERS ?? '1-12,14,16').split(',').flatMap((part) => {
  const m = /^\s*(\d+)(?:\s*-\s*(\d+))?\s*$/.exec(part);
  if (!m) throw new Error(`ORDERS inválido: "${part}". Use, por exemplo, 1-12,14,16.`);
  const a = Number(m[1]);
  const b = Number(m[2] ?? m[1]);
  return Array.from({ length: b - a + 1 }, (_, i) => a + i);
});

async function main() {
  const tenantName = process.env.MIGRATION_TENANT ?? 'GEBER';
  // parte das tabelas não permite exclusão pelo usuário do sistema: usa a conexão de administração
  const db = new PrismaClient({ datasources: { db: { url: process.env.DIRECT_URL ?? process.env.DATABASE_URL } } });
  try {
    const tenants = await db.tenant.findMany({ where: { name: { contains: tenantName, mode: 'insensitive' } }, select: { id: true, name: true } });
    if (tenants.length !== 1) throw new Error(`Esperava exatamente 1 empresa com "${tenantName}" no nome; encontrei ${tenants.length}.`);
    const tenantId = tenants[0].id;

    await db.$transaction(async (tx) => {
      if (!apply) await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      await tx.$queryRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
      const orders = await tx.salesOrder.findMany({
        where: { tenantId, number: { in: numbers } }, orderBy: { number: 'asc' },
        include: { items: true, returns: true, commissions: true, fiscalDocuments: true, shipments: true, deliveryStops: true, externalOrders: true },
      });
      const deleted: number[] = [];
      const skipped: string[] = [];
      const preserved: string[] = [];

      for (const o of orders) {
        const titles = await tx.financialTitle.findMany({ where: { tenantId, origin: 'SALES_ORDER', originRef: { startsWith: `${o.id}:` } }, select: { id: true, status: true } });
        const titleIds = titles.map((t) => t.id);
        const returnIds = o.returns.map((r) => r.id);
        const kept = o.fiscalDocuments.filter((d) => d.environment !== 'HOMOLOGACAO'); // guarda obrigatória: nunca apagadas
        const keptIds = kept.map((d) => d.id);
        const docIds = o.fiscalDocuments.filter((d) => d.environment === 'HOMOLOGACAO').map((d) => d.id);
        const why = [
          !keepNotes && kept.length > 0 && 'tem nota em produção ou sem ambiente definido (use --keep-notes)',
          kept.some((d) => !SETTLED.includes(d.status)) && 'tem nota em produção autorizada ou em transmissão: cancele a nota antes',
          !['CANCELLED', 'CLOSED', 'DRAFT'].includes(o.status) && `pedido em andamento (${o.status})`,
          titles.some((t) => t.status !== 'CANCELLED') && 'tem conta a receber não cancelada',
          (await tx.bankCharge.count({ where: { tenantId, titleId: { in: titleIds }, status: { notIn: ['CANCELLED', 'FAILED'] } } })) > 0 && 'tem boleto/Pix ativo: cancele a cobrança antes',
          (await tx.financialSettlement.count({ where: { tenantId, titleId: { in: titleIds } } })) > 0 && 'tem baixa de dinheiro',
          (await tx.negotiationTitle.count({ where: { tenantId, titleId: { in: titleIds } } })) > 0 && 'tem negociação',
          (await tx.customerCreditEntry.count({ where: { tenantId, OR: [{ orderId: o.id }, { returnId: { in: returnIds } }, { titleId: { in: titleIds } }] } })) > 0 && 'movimentou crédito do cliente',
          o.commissions.some((c) => c.status === 'PAID' || c.payoutTitleId) && 'tem comissão paga ou a pagar',
          o.externalOrders.length > 0 && 'veio de marketplace',
        ].filter(Boolean);
        if (why.length) { skipped.push(`#${o.number}: ${why.join('; ')}`); continue; }
        deleted.push(o.number);
        for (const d of kept) preserved.push(`#${o.number}: ${d.model === '65' ? 'NFC-e' : 'NF-e'} ${d.number ?? 's/nº'} série ${d.series ?? '-'} (${d.status})`);
        if (!apply) continue;

        const stopIds = o.deliveryStops.map((s) => s.id);
        const shipmentIds = o.shipments.map((s) => s.id);
        await tx.deliveryProof.deleteMany({ where: { tenantId, stopId: { in: stopIds } } });
        await tx.deliveryStop.deleteMany({ where: { tenantId, id: { in: stopIds } } });
        await tx.shipmentEvent.deleteMany({ where: { tenantId, shipmentId: { in: shipmentIds } } });
        await tx.shipment.deleteMany({ where: { tenantId, id: { in: shipmentIds } } });
        await tx.orderCheck.deleteMany({ where: { tenantId, orderId: o.id } });
        await tx.fiscalEvent.deleteMany({ where: { tenantId, documentId: { in: docIds } } });
        await tx.fiscalXmlFile.deleteMany({ where: { tenantId, documentId: { in: docIds } } });
        await tx.fiscalDocumentItem.deleteMany({ where: { tenantId, documentId: { in: docIds } } });
        await tx.fiscalDocument.deleteMany({ where: { tenantId, id: { in: docIds } } });
        await tx.fiscalDocument.updateMany({ where: { tenantId, id: { in: keptIds } }, data: { salesOrderId: null, returnId: null } });
        await tx.bankCharge.deleteMany({ where: { tenantId, titleId: { in: titleIds } } });
        await tx.titleBoletoFile.deleteMany({ where: { tenantId, titleId: { in: titleIds } } });
        await tx.financialTitle.deleteMany({ where: { tenantId, id: { in: titleIds } } });
        await tx.salesCommission.deleteMany({ where: { tenantId, orderId: o.id } });
        await tx.returnItem.deleteMany({ where: { tenantId, returnId: { in: returnIds } } });
        await tx.returnRequest.deleteMany({ where: { tenantId, orderId: o.id } });
        await tx.salesOrderItem.deleteMany({ where: { tenantId, orderId: o.id } });
        await tx.salesOrder.delete({ where: { id: o.id } });
        await tx.auditLog.create({ data: { tenantId, action: 'sales_order.test_data_deleted', entity: 'sales_order', entityId: o.id, metadata: { number: o.number, status: o.status, total: o.total.toString(), keptFiscalDocumentIds: keptIds } } });
      }

      console.log(apply ? `APAGADO — ${tenants[0].name}` : `SIMULAÇÃO (nada foi apagado; use --apply) — ${tenants[0].name}`);
      console.log(`${apply ? 'Pedidos apagados' : 'Pedidos que seriam apagados'} (${deleted.length}): ${deleted.map((n) => `#${n}`).join(', ') || 'nenhum'}`);
      if (preserved.length) console.log(`Notas de produção que continuam guardadas no Fiscal (${preserved.length}):\n  ${preserved.join('\n  ')}`);
      console.log(`Pulados (${skipped.length}):${skipped.length ? `\n  ${skipped.join('\n  ')}` : ' nenhum'}`);
    }, { timeout: 120_000 });
  } finally {
    await db.$disconnect();
  }
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); console.error('Nada foi apagado: a operação inteira é desfeita em caso de erro.'); process.exitCode = 1; });
