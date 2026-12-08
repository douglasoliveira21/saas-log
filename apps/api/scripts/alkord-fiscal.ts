/**
 * Relatório SÓ DE LEITURA: quais CFOP e impostos o Alkord aplicou por NCM e UF, a partir do XML das notas autorizadas.
 * Não grava nada, não cria regra e não altera produto.
 *
 *   npx tsx scripts/alkord-fiscal.ts                                              (XMLs já importados para o sistema)
 *   ALKORD_APP_KEY=... ALKORD_APP_SECRET=... npx tsx scripts/alkord-fiscal.ts     (busca as notas direto no Alkord)
 *
 * Variável opcional: MIGRATION_TENANT (padrão GEBER). Saída: resumo no terminal e CSV (ponto e vírgula) ao final.
 */
import { PrismaClient } from '@prisma/client';
import { loadEnv } from '../src/config/app.config';
import { reportCsv, ruleReport } from '../src/fiscal/xml-rules';

loadEnv();

const key = process.env.ALKORD_APP_KEY;
const secret = process.env.ALKORD_APP_SECRET;
const tenantName = process.env.MIGRATION_TENANT ?? 'GEBER';

async function fromAlkord(): Promise<string[]> {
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
    // 'E' = emitida (autorizada)
    for (const row of rows) if (row.SITUACAO === 'E' && row.NFE?.XML) out.push(String(row.NFE.XML));
    start += rows.length;
    if (!rows.length || start >= Number(page.TOTAL_REGISTROS ?? start)) return out;
    if (start % 1000 === 0) console.error(`lendo notas do Alkord: ${start}/${page.TOTAL_REGISTROS}`);
  }
}

async function fromDatabase(): Promise<string[]> {
  const db = new PrismaClient({ datasources: { db: { url: process.env.DIRECT_URL ?? process.env.DATABASE_URL } } });
  try {
    const tenants = await db.tenant.findMany({ where: { name: { contains: tenantName, mode: 'insensitive' } }, select: { id: true, name: true } });
    if (tenants.length !== 1) throw new Error(`Esperava exatamente 1 empresa com "${tenantName}" no nome; encontrei ${tenants.length}. Use MIGRATION_TENANT.`);
    const files = await db.fiscalXmlFile.findMany({
      where: { tenantId: tenants[0].id, kind: 'AUTHORIZED', source: { startsWith: 'Alkord' }, document: { status: 'AUTHORIZED' } },
      select: { content: true },
    });
    return files.map((f) => f.content);
  } finally { await db.$disconnect(); }
}

async function main() {
  const xmls = key && secret ? await fromAlkord() : await fromDatabase();
  if (!xmls.length) {
    console.log('Nenhuma nota com XML encontrada. Rode informando ALKORD_APP_KEY e ALKORD_APP_SECRET para buscar direto no Alkord.');
    return;
  }
  const r = ruleReport(xmls);
  console.log(`Notas lidas: ${r.read} · usadas (vendas em produção): ${r.used} · ignoradas: ${r.skipped} · combinações: ${r.combos.length}`);
  console.log(`\nCódigos que este sistema ainda NÃO emite: ${r.unsupported.join(', ') || 'nenhum'}`);
  console.log(`\nMesmo NCM e UF com CFOP/ICMS diferentes (${r.conflicts.length}):${r.conflicts.map((c) => `\n  - ${c}`).join('') || ' nenhum'}`);
  console.log(`\n----- CSV -----\n${reportCsv(r)}`);
}

main().catch((e) => { console.error((e as Error).message); process.exit(1); });
