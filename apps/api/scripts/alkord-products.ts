/**
 * Atualiza SÓ o catálogo de produtos de uma empresa a partir do Alkord. Não mexe em clientes, vendas nem notas.
 *
 *   ALKORD_APP_KEY=... ALKORD_APP_SECRET=... npx -w apps/api tsx scripts/alkord-products.ts            (SIMULA: não grava nada)
 *   ... scripts/alkord-products.ts --apply              (grava cadastro e preços)
 *   ... scripts/alkord-products.ts --apply --stock      (também iguala o estoque ao do Alkord)
 *
 * Regras: reconhece o produto já cadastrado por (1) SKU ALKORD-<código>, (2) código de barras, (3) nome igual (sem acento/maiúsculas),
 * (4) SKU igual ao código do Alkord quando o nome também parece o mesmo. Código igual com nome diferente NÃO é gravado: é listado. Nunca apaga um campo preenchido porque veio vazio;
 * não altera unidade de venda/unidades por caixa; produto vendido por caixa mantém o preço atual (o do Alkord é por unidade).
 * Variáveis opcionais: MIGRATION_TENANT (padrão GEBER), MIGRATION_WAREHOUSE (padrão CD01).
 */
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { loadEnv } from '../src/config/app.config';

loadEnv();

type Row = Record<string, any>;
const key = process.env.ALKORD_APP_KEY;
const secret = process.env.ALKORD_APP_SECRET;
const tenantName = process.env.MIGRATION_TENANT ?? 'GEBER';
const warehouseCode = process.env.MIGRATION_WAREHOUSE ?? 'CD01';
const apply = process.argv.includes('--apply');
const withStock = process.argv.includes('--stock');

const text = (v: unknown) => String(v ?? '').trim() || undefined;
const digits = (v: unknown) => String(v ?? '').replace(/\D/g, '') || undefined;
const money = (v: unknown) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : undefined; };

async function fetchProducts(): Promise<Row[]> {
  const out: Row[] = [];
  for (;;) {
    const url = new URL('https://api.alkord.com.br/produtos');
    url.searchParams.set('registro_inicial', String(out.length));
    url.searchParams.set('numero_registros', '100');
    let r: Response | undefined;
    for (let attempt = 0; attempt < 5; attempt++) {
      r = await fetch(url, { headers: { 'application-key': key!, 'application-secret': secret! }, signal: AbortSignal.timeout(60_000) });
      if (r.ok || ![429, 500, 502, 503, 504].includes(r.status)) break;
      await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
    }
    if (!r?.ok) throw new Error(`Alkord /produtos: HTTP ${r?.status}`);
    const page = (await r.json()) as { TOTAL_REGISTROS?: number; REGISTROS?: Row[] };
    const rows = page.REGISTROS ?? [];
    out.push(...rows);
    if (!rows.length || out.length >= Number(page.TOTAL_REGISTROS ?? out.length)) return out;
  }
}

/** Campos que o Alkord informa; os vazios ficam de fora para não apagar o que já está cadastrado. */
function fieldsOf(row: Row) {
  const price = row.PRECOS?.find((x: Row) => Number(x.UNIDADE) === 0) ?? row.PRECOS?.[0];
  const data: Row = {
    name: text(row.NOME),
    barcode: digits(row.CODIGO_BARRAS),
    brand: text(row.FABRICANTE?.APELIDO ?? row.FABRICANTE?.NOME),
    ncm: digits(row.NCM),
    cest: digits(row.CEST),
    taxOrigin: Number.isInteger(row.ORIGEM) && row.ORIGEM >= 0 && row.ORIGEM <= 8 ? row.ORIGEM : undefined,
    suggestedPrice: money(price?.PRECO_VENDA),
    costPrice: money(price?.PRECO_CUSTO),
  };
  for (const k of Object.keys(data)) if (data[k] === undefined) delete data[k];
  return data;
}

const stockOf = (row: Row) => Math.max(0, Math.round((row.ESTOQUES ?? []).filter((x: Row) => Number(x.LOCALIZACAO) === 0).reduce((n: number, x: Row) => n + Number(x.QUANTIDADE_ATUAL || 0), 0)));

/** Nome comparável: sem acentos, maiúsculas e sem pontuação/espaços repetidos. */
const norm = (v: unknown) => String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
/** Os nomes parecem o mesmo produto? (metade ou mais das palavras em comum) */
const similar = (a: string, b: string) => { const x = new Set(norm(a).split(' ')); const y = new Set(norm(b).split(' ')); const common = [...x].filter((w) => y.has(w)).length; return common / Math.max(x.size, y.size) >= 0.5; };

interface Existing { id: string; sku: string; name: string; barcode: string | null }

/** Acha o produto já cadastrado. `conflict` = código igual mas nome diferente (não dá para saber se é o mesmo). */
export function matchProduct(code: number, name: string, barcode: string | undefined, list: Existing[], taken: Set<string>): { product?: Existing; by?: string; conflict?: Existing } {
  const free = list.filter((p) => !taken.has(p.id));
  const bySku = free.find((p) => p.sku.toUpperCase() === `ALKORD-${code}`);
  if (bySku) return { product: bySku, by: 'sku ALKORD' };
  const byBarcode = barcode ? free.find((p) => p.barcode === barcode) : undefined;
  if (byBarcode) return { product: byBarcode, by: 'código de barras' };
  const sameName = free.filter((p) => norm(p.name) === norm(name));
  if (sameName.length === 1) return { product: sameName[0], by: 'nome igual' };
  const byCode = free.find((p) => /^\d+$/.test(p.sku.trim()) && Number(p.sku) === code);
  if (byCode) return similar(byCode.name, name) ? { product: byCode, by: 'código + nome parecido' } : { conflict: byCode };
  return {};
}

async function main() {
  if (!key || !secret) throw new Error('Defina ALKORD_APP_KEY e ALKORD_APP_SECRET no ambiente (não grave as chaves em arquivos).');
  const direct = new PrismaClient({ datasources: { db: { url: process.env.DIRECT_URL ?? process.env.DATABASE_URL } } });
  const tenants = await direct.tenant.findMany({ where: { name: { contains: tenantName, mode: 'insensitive' } }, select: { id: true, name: true } });
  if (tenants.length !== 1) throw new Error(`Esperava exatamente 1 empresa com "${tenantName}" no nome; encontrei ${tenants.length}: ${tenants.map((t) => t.name).join(' | ')}. Use MIGRATION_TENANT.`);
  const tenant = tenants[0];
  const owner = await direct.membership.findFirst({ where: { tenantId: tenant.id, role: { key: 'owner' } }, select: { userId: true } });
  const warehouse = await direct.warehouse.findFirst({ where: { tenantId: tenant.id, code: warehouseCode }, select: { id: true } });
  await direct.$disconnect();
  if (!owner) throw new Error('A empresa não possui usuário proprietário.');
  if (withStock && !warehouse) throw new Error(`Depósito não encontrado: ${warehouseCode}`);

  const source = await fetchProducts();
  const db = new PrismaService();
  await db.$connect();
  const ctx = { tenantId: tenant.id, userId: owner.userId };
  const run = randomUUID().slice(0, 8);
  const result = { created: 0, updated: 0, unchanged: 0, stockAdjusted: 0, boxPriceKept: 0, errors: [] as string[] };
  const matchedBy: Record<string, number> = {};
  const conflicts: string[] = [];
  const createdSamples: string[] = [];
  const taken = new Set<string>(); // cada produto do sistema casa com um só do Alkord
  const priceChanges: string[] = [];

  let existingProducts: Existing[] = [];
  try {
    existingProducts = await db.withContext(ctx, (tx) => tx.product.findMany({ where: { tenantId: tenant.id }, select: { id: true, sku: true, name: true, barcode: true } }));
    for (const row of source) {
      const code = Number(row.CODIGO);
      const data = fieldsOf(row);
      if (!code || !data.name) continue;
      const match = matchProduct(code, String(data.name), data.barcode as string | undefined, existingProducts, taken);
      if (match.conflict) { conflicts.push(`Alkord ${code} "${data.name}" × sistema ${match.conflict.sku} "${match.conflict.name}"`); continue; }
      if (match.product) { taken.add(match.product.id); matchedBy[match.by!] = (matchedBy[match.by!] ?? 0) + 1; } else if (createdSamples.length < 15) createdSamples.push(`${code} ${data.name}`);
      try {
        await db.withContext(ctx, async (tx) => {
          const sku = `ALKORD-${code}`;
          const current = match.product ? await tx.product.findUnique({ where: { id: match.product.id } }) : null;

          const categoryName = text(row.CATEGORIA?.NOME);
          if (categoryName) {
            const existing = await tx.productCategory.findUnique({ where: { tenantId_name: { tenantId: tenant.id, name: categoryName } } });
            if (existing) data.categoryId = existing.id;
            else if (apply) data.categoryId = (await tx.productCategory.create({ data: { tenantId: tenant.id, name: categoryName } })).id;
          }
          // o preço do Alkord é por unidade: em produto vendido por caixa, o preço cadastrado (o da caixa) é preservado
          if (current?.unitsPerBox) { delete data.suggestedPrice; delete data.costPrice; result.boxPriceKept++; }

          let productId = current?.id;
          if (!current) {
            result.created++;
            if (apply) productId = (await tx.product.create({ data: { ...(data as { name: string }), tenantId: tenant.id, sku } })).id;
          } else {
            const now = current as unknown as Row;
            const changed = Object.fromEntries(Object.entries(data).filter(([k, v]) => (['suggestedPrice', 'costPrice'].includes(k) ? Number(now[k] ?? 0) !== v : now[k] !== v)));
            if (changed.suggestedPrice !== undefined) priceChanges.push(`${current.sku} ${current.name}: ${Number(current.suggestedPrice ?? 0).toFixed(2)} → ${Number(changed.suggestedPrice).toFixed(2)}`);
            if (Object.keys(changed).length) { result.updated++; if (apply) await tx.product.update({ where: { id: current.id }, data: changed }); } else result.unchanged++;
          }

          if (withStock && warehouse) {
            const qty = stockOf(row);
            const balance = productId ? await tx.stockBalance.findUnique({ where: { productId_warehouseId: { productId, warehouseId: warehouse.id } } }) : null;
            const before = balance?.onHand ?? 0;
            if (before !== qty) {
              if (balance && qty < balance.reserved) throw new Error(`estoque do Alkord (${qty}) é menor que o reservado em pedidos (${balance.reserved}); não alterado`);
              result.stockAdjusted++;
              if (apply && productId) {
                await tx.stockBalance.upsert({ where: { productId_warehouseId: { productId, warehouseId: warehouse.id } }, create: { tenantId: tenant.id, productId, warehouseId: warehouse.id, onHand: qty }, update: { onHand: qty } });
                await tx.stockMovement.create({ data: { tenantId: tenant.id, productId, warehouseId: warehouse.id, type: 'ADJUSTMENT', quantity: qty - before, balanceBefore: before, balanceAfter: qty, reason: 'Atualização Alkord', reference: `ALKORD:${code}`, idempotencyKey: `alkord-sync:${run}:${code}`, createdById: owner.userId } });
              }
            }
          }
        });
      } catch (e) {
        result.errors.push(`${code} ${data.name}: ${(e as Error).message.split('\n').pop()}`);
      }
    }
  } finally {
    await db.$disconnect();
  }

  const untouched = existingProducts.filter((p) => !taken.has(p.id));
  console.log(JSON.stringify({ produtosJaNoSistema: existingProducts.length, casadosPor: matchedBy, conflitos: conflicts.length, exemplosDeConflito: conflicts.slice(0, 15), exemplosQueSeriamCriados: createdSamples, noSistemaSemCorrespondencia: untouched.length, exemplosSemCorrespondencia: untouched.slice(0, 15).map((p) => `${p.sku} ${p.name}`) }, null, 2));
  console.log(JSON.stringify({ modo: apply ? 'GRAVADO' : 'SIMULAÇÃO (nada foi gravado; use --apply)', empresa: tenant.name, produtosNoAlkord: source.length, estoque: withStock ? 'sincronizado' : 'não alterado', ...result, errors: result.errors.slice(0, 20), totalErros: result.errors.length, mudancasDePreco: priceChanges.length, exemplosDePreco: priceChanges.slice(0, 30) }, null, 2));
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; });
