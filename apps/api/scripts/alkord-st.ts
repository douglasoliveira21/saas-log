/**
 * Preenche no cadastro dos produtos o ICMS-ST cobrado antes ("ST retido": base, alíquota, ICMS do substituto, ICMS retido e FCP,
 * por unidade), copiando da nota MAIS RECENTE que o Alkord emitiu para cada produto com CST 60 / CSOSN 500.
 *
 *   ALKORD_APP_KEY=... ALKORD_APP_SECRET=... npx tsx scripts/alkord-st.ts             (SIMULA: não grava nada)
 *   ... scripts/alkord-st.ts --apply                                                   (grava só em quem ainda está vazio)
 *   ... scripts/alkord-st.ts --apply --overwrite                                       (também substitui o que já está preenchido)
 *
 * Só mexe nos 5 campos de ST retido. Pula valores incoerentes (ICMS retido ≠ base × (alíquota + FCP) − ICMS do substituto). Pula o produto quando a unidade da nota do Alkord é diferente da unidade da nota deste sistema
 * (os valores são por unidade e ficariam errados). Variável opcional: MIGRATION_TENANT (padrão GEBER).
 */
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { loadEnv } from '../src/config/app.config';
import { stRetainedConsistent, stRetainedFromXmls } from '../src/fiscal/xml-rules';
import { matchProduct } from './alkord-match';

loadEnv();

const key = process.env.ALKORD_APP_KEY;
const secret = process.env.ALKORD_APP_SECRET;
const tenantName = process.env.MIGRATION_TENANT ?? 'GEBER';
const apply = process.argv.includes('--apply');
const overwrite = process.argv.includes('--overwrite');
const FIELDS = ['stRetBase', 'stRetPct', 'stRetSubstitute', 'stRetValue', 'stRetFcpPct'] as const;

async function invoices(): Promise<string[]> {
  const out: string[] = [];
  for (let start = 0; ;) {
    const url = new URL('https://api.alkord.com.br/notas_fiscais_emitidas');
    url.searchParams.set('registro_inicial', String(start));
    url.searchParams.set('numero_registros', '100');
    let r: Response | undefined;
    for (let attempt = 0; attempt < 5; attempt++) {
      r = await fetch(url, { headers: { 'application-key': key!, 'application-secret': secret! }, signal: AbortSignal.timeout(60_000) });
      if (r.ok || ![429, 500, 502, 503, 504].includes(r.status)) break;
      await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
    }
    if (!r?.ok) throw new Error(`Alkord /notas_fiscais_emitidas: HTTP ${r?.status}`);
    const page = (await r.json()) as { TOTAL_REGISTROS?: number; REGISTROS?: { SITUACAO?: string; NFE?: { XML?: string } }[] };
    const rows = page.REGISTROS ?? [];
    for (const row of rows) if (row.SITUACAO === 'E' && row.NFE?.XML) out.push(String(row.NFE.XML));
    start += rows.length;
    if (!rows.length || start >= Number(page.TOTAL_REGISTROS ?? start)) return out;
    if (start % 1000 === 0) console.error(`lendo notas do Alkord: ${start}/${page.TOTAL_REGISTROS}`);
  }
}

async function main() {
  if (!key || !secret) throw new Error('Defina ALKORD_APP_KEY e ALKORD_APP_SECRET no ambiente (não grave as chaves em arquivos).');
  const direct = new PrismaClient({ datasources: { db: { url: process.env.DIRECT_URL ?? process.env.DATABASE_URL } } });
  const tenants = await direct.tenant.findMany({ where: { name: { contains: tenantName, mode: 'insensitive' } }, select: { id: true, name: true } });
  if (tenants.length !== 1) throw new Error(`Esperava exatamente 1 empresa com "${tenantName}" no nome; encontrei ${tenants.length}. Use MIGRATION_TENANT.`);
  const tenant = tenants[0];
  const owner = await direct.membership.findFirst({ where: { tenantId: tenant.id, role: { key: 'owner' } }, select: { userId: true } });
  await direct.$disconnect();
  if (!owner) throw new Error('A empresa não possui usuário proprietário.');

  const source = stRetainedFromXmls(await invoices());
  const db = new PrismaService();
  await db.$connect();
  const ctx = { tenantId: tenant.id, userId: owner.userId };
  const res = { comST: source.size, preenchidos: 0, jaPreenchidos: 0, iguais: 0, naoEncontrados: [] as string[], conflitos: [] as string[], unidadeDiferente: [] as string[], incoerentes: [] as string[], exemplos: [] as string[] };
  try {
    const products = await db.withContext(ctx, (tx) => tx.product.findMany({ where: { tenantId: tenant.id } }));
    const taken = new Set<string>();
    for (const s of source.values()) {
      const m = matchProduct(Number(s.code), s.name, s.gtin ?? undefined, products, taken);
      if (m.conflict) { res.conflitos.push(`Alkord ${s.code} "${s.name}" × ${m.conflict.sku} "${m.conflict.name}"`); continue; }
      const p = m.product ? products.find((x) => x.id === m.product!.id)! : undefined;
      if (!p) { res.naoEncontrados.push(`${s.code} ${s.name}`); continue; }
      taken.add(p.id);
      if (!stRetainedConsistent(s.perUnit)) { res.incoerentes.push(`${p.sku} ${p.name}: ${JSON.stringify(s.perUnit)} (nota ${s.issued.slice(0, 10)})`); continue; }
      const unit = (p.unitsPerBox ? 'UN' : p.saleUnit).toUpperCase();
      if (unit !== s.unit) { res.unidadeDiferente.push(`${p.sku} ${p.name}: Alkord ${s.unit} × aqui ${unit}`); continue; }
      const data = { stRetBase: s.perUnit.base, stRetPct: s.perUnit.pct, stRetSubstitute: s.perUnit.substitute, stRetValue: s.perUnit.value, stRetFcpPct: s.perUnit.fcpPct };
      const filled = FIELDS.some((f) => p[f] !== null);
      if (FIELDS.every((f) => p[f] !== null && Number(p[f]) === data[f])) { res.iguais++; continue; }
      if (filled && !overwrite) { res.jaPreenchidos++; continue; }
      res.preenchidos++;
      if (res.exemplos.length < 15) res.exemplos.push(`${p.sku} ${p.name} (${unit}): base ${data.stRetBase} · pST ${data.stRetPct}% · substituto ${data.stRetSubstitute} · retido ${data.stRetValue} · FCP ${data.stRetFcpPct}% — nota ${s.issued.slice(0, 10)}`);
      if (apply) await db.withContext(ctx, async (tx) => {
        await tx.product.update({ where: { id: p.id }, data });
        await tx.auditLog.create({ data: { tenantId: tenant.id, userId: owner.userId, action: 'product.st_retained_imported', entity: 'product', entityId: p.id, metadata: { source: 'Alkord', invoiceKey: s.key, before: Object.fromEntries(FIELDS.map((f) => [f, p[f]?.toString() ?? null])), after: data } } });
      });
    }
  } finally { await db.$disconnect(); }
  console.log(JSON.stringify({ modo: apply ? 'GRAVADO' : 'SIMULAÇÃO (nada foi gravado; use --apply)', empresa: tenant.name, ...res, naoEncontrados: res.naoEncontrados.length, exemplosNaoEncontrados: res.naoEncontrados.slice(0, 15) }, null, 2));
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; });
