/**
 * Simulação da limpeza de vendas de teste: SÓ LÊ e lista o que cada pedido gerou. Não apaga nem altera nada.
 *
 *   npx tsx scripts/sales-cleanup-report.ts                    (pedidos 1 a 28 da GEBER)
 *   npx tsx scripts/sales-cleanup-report.ts --from 1 --to 28
 *
 * Variável opcional: MIGRATION_TENANT (padrão GEBER).
 */
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { loadEnv } from '../src/config/app.config';

loadEnv();

const arg = (name: string, fallback: number) => {
  const i = process.argv.indexOf(`--${name}`);
  const v = i < 0 ? fallback : Number(process.argv[i + 1]);
  if (!Number.isInteger(v) || v < 1) throw new Error(`--${name} precisa ser um número de pedido.`);
  return v;
};
const money = (v: unknown) => Number(v ?? 0).toFixed(2);
const day = (d: Date) => d.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });

async function main() {
  const from = arg('from', 1);
  const to = arg('to', 28);
  const tenantName = process.env.MIGRATION_TENANT ?? 'GEBER';

  const direct = new PrismaClient({ datasources: { db: { url: process.env.DIRECT_URL ?? process.env.DATABASE_URL } } });
  const tenants = await direct.tenant.findMany({ where: { name: { contains: tenantName, mode: 'insensitive' } }, select: { id: true, name: true } });
  if (tenants.length !== 1) throw new Error(`Esperava exatamente 1 empresa com "${tenantName}" no nome; encontrei ${tenants.length}.`);
  const tenant = tenants[0];
  const owner = await direct.membership.findFirst({ where: { tenantId: tenant.id, role: { key: 'owner' } }, select: { userId: true } });
  await direct.$disconnect();
  if (!owner) throw new Error('A empresa não possui usuário proprietário.');

  const db = new PrismaService();
  await db.$connect();
  try {
    // mesma proteção por empresa do sistema, em uma transação somente leitura e com prazo maior que o padrão
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      await tx.$queryRaw`SELECT set_config('app.tenant_id', ${tenant.id}, true), set_config('app.user_id', ${owner.userId}, true)`;
      const tenantId = tenant.id;
      const all = await tx.salesOrder.findMany({
        where: { tenantId }, orderBy: { number: 'asc' },
        include: { fiscalDocuments: true, returns: true, commissions: true, shipments: true, deliveryStops: true, externalOrders: true },
      });
      const selected = all.filter((o) => o.number >= from && o.number <= to);
      const alerts = { notasAutorizadasEmProducao: [] as string[], boletosOuPixNoBanco: [] as string[], pedidosComDinheiroBaixado: [] as number[], pedidosDeMarketplace: [] as number[] };
      const stock = new Map<string, number>(); // produto → quanto o saldo mudou por causa desses pedidos

      console.log(`SIMULAÇÃO (nada foi apagado) — ${tenant.name} — pedidos ${from} a ${to}\n`);
      for (const o of selected) {
        const titles = await tx.financialTitle.findMany({ where: { tenantId, origin: 'SALES_ORDER', originRef: { startsWith: `${o.id}:` } }, include: { settlements: true } });
        const charges = titles.length ? await tx.bankCharge.findMany({ where: { tenantId, titleId: { in: titles.map((t) => t.id) } }, select: { kind: true, status: true, environment: true, amount: true } }) : [];
        const reservations = await tx.stockReservation.findMany({ where: { tenantId, OR: [{ idempotencyKey: { startsWith: `order:${o.id}:` } }, { reference: `pedido:${o.number}` }] } });
        const movements = await tx.stockMovement.findMany({ where: { tenantId, reference: { in: [`pedido:${o.number}`, ...reservations.map((r) => `reserva:${r.id}`)] } } });
        for (const m of movements) stock.set(m.productId, (stock.get(m.productId) ?? 0) + (m.balanceAfter - m.balanceBefore));

        const paid = titles.reduce((s, t) => s + t.settlements.reduce((a, x) => a + Number(x.amount), 0), 0);
        const notes = o.fiscalDocuments.map((d) => `${d.model === '65' ? 'NFC-e' : 'NF-e'} ${d.number ?? 's/nº'} série ${d.series ?? '-'} ${d.environment ?? '-'} ${d.status}`);
        for (const d of o.fiscalDocuments) if (d.environment === 'PRODUCAO' && (d.authProtocol || d.status === 'AUTHORIZED')) alerts.notasAutorizadasEmProducao.push(`pedido ${o.number}: ${d.model === '65' ? 'NFC-e' : 'NF-e'} ${d.number} série ${d.series} (${d.status})`);
        for (const c of charges) if (['ISSUED', 'PAID', 'PENDING'].includes(c.status)) alerts.boletosOuPixNoBanco.push(`pedido ${o.number}: ${c.kind} ${money(c.amount)} ${c.status} ${c.environment}`);
        if (Math.abs(paid) >= 0.01) alerts.pedidosComDinheiroBaixado.push(o.number);
        if (o.externalOrders.length) alerts.pedidosDeMarketplace.push(o.number);

        console.log([
          `#${o.number} ${day(o.createdAt)} ${o.status} R$ ${money(o.total)}`,
          notes.length ? `notas: ${notes.join('; ')}` : '',
          titles.length ? `contas a receber: ${titles.length} (${titles.map((t) => t.status).join(',')}), baixado R$ ${money(paid)}` : '',
          reservations.some((r) => r.status === 'ACTIVE') ? `estoque reservado: ${reservations.filter((r) => r.status === 'ACTIVE').reduce((s, r) => s + r.quantity, 0)} un` : '',
          movements.length ? `movimentos de estoque: ${movements.length}` : '',
          o.returns.length ? `devoluções: ${o.returns.length}` : '',
          o.commissions.length ? `comissões: ${o.commissions.length} (${[...new Set(o.commissions.map((c) => c.status))].join(',')})` : '',
          o.deliveryStops.length || o.shipments.length ? `entregas/envios: ${o.deliveryStops.length + o.shipments.length}` : '',
        ].filter(Boolean).join(' | '));
      }

      const products = await tx.product.findMany({ where: { tenantId, id: { in: [...stock.keys()] } }, select: { id: true, sku: true, name: true } });
      console.log('\nQuanto o saldo mudou por causa desses pedidos (negativo = saiu):');
      for (const p of products) if (stock.get(p.id)) console.log(`  ${p.sku} ${p.name}: ${stock.get(p.id)}`);
      if (![...stock.values()].some(Boolean)) console.log('  nenhum');

      console.log('\nATENÇÃO:');
      console.log(JSON.stringify(alerts, null, 2));
      console.log(`Pedidos selecionados: ${selected.length}. Ficam fora: ${all.filter((o) => !selected.includes(o)).map((o) => `#${o.number} (${o.status})`).join(', ') || 'nenhum'}`);
    }, { timeout: 120_000 });
  } finally {
    await db.$disconnect();
  }
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; });
