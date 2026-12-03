/**
 * Atualiza os clientes de uma empresa a partir do Alkord e vincula a carteira de cada vendedor (campo RESPONSAVEL do Alkord).
 *
 *   ALKORD_APP_KEY=... ALKORD_APP_SECRET=... npx tsx scripts/alkord-customers.ts            (SIMULA: não grava nada)
 *   ... scripts/alkord-customers.ts --apply                      (grava clientes e carteira)
 *   ... scripts/alkord-customers.ts --apply --create-sellers     (também cadastra vendedores que ainda não existem)
 *
 * Regras: reconhece o cliente já cadastrado por (1) vínculo de uma importação anterior, (2) CPF/CNPJ, (3) nome igual quando
 * não há documento divergente. Só PREENCHE campos vazios (não sobrescreve o que foi editado no sistema). A carteira segue o
 * Alkord; cliente sem responsável lá mantém a carteira atual. Clientes excluídos no Alkord não são criados.
 * Variáveis opcionais: MIGRATION_TENANT (padrão GEBER); SELLER_IGNORE (nomes que não são pessoas, padrão MARKETPLACE);
 * ALKORD_CUSTOMERS_FILE (JSON local no lugar da API, para testes).
 */
import { readFileSync } from 'node:fs';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { loadEnv } from '../src/config/app.config';

loadEnv();

type Row = Record<string, any>;
const key = process.env.ALKORD_APP_KEY;
const secret = process.env.ALKORD_APP_SECRET;
const file = process.env.ALKORD_CUSTOMERS_FILE;
const tenantName = process.env.MIGRATION_TENANT ?? 'GEBER';
const apply = process.argv.includes('--apply');
const createSellers = process.argv.includes('--create-sellers');

const text = (v: unknown) => String(v ?? '').trim() || undefined;
const digits = (v: unknown) => String(v ?? '').replace(/\D/g, '');
const norm = (v: unknown) => String(v ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
const documentOf = (v: unknown) => { const d = digits(v); return [11, 14].includes(d.length) && !/^(\d)\1+$/.test(d) ? d : undefined; };
const ignored = new Set((process.env.SELLER_IGNORE ?? 'MARKETPLACE').split(',').map(norm));

async function fetchCustomers(): Promise<Row[]> {
  if (file) return JSON.parse(readFileSync(file, 'utf8')) as Row[];
  if (!key || !secret) throw new Error('Defina ALKORD_APP_KEY e ALKORD_APP_SECRET no ambiente (não grave as chaves em arquivos).');
  const out: Row[] = [];
  for (;;) {
    const url = new URL('https://api.alkord.com.br/clientes');
    url.searchParams.set('registro_inicial', String(out.length));
    url.searchParams.set('numero_registros', '100');
    let r: Response | undefined;
    for (let attempt = 0; attempt < 5; attempt++) {
      r = await fetch(url, { headers: { 'application-key': key, 'application-secret': secret }, signal: AbortSignal.timeout(60_000) });
      if (r.ok || ![429, 500, 502, 503, 504].includes(r.status)) break;
      await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
    }
    if (!r?.ok) throw new Error(`Alkord /clientes: HTTP ${r?.status}`);
    const page = (await r.json()) as { TOTAL_REGISTROS?: number; REGISTROS?: Row[] };
    const rows = page.REGISTROS ?? [];
    out.push(...rows);
    if (out.length % 1000 < 100) console.error(`lendo clientes do Alkord: ${out.length}/${page.TOTAL_REGISTROS}`);
    if (!rows.length || out.length >= Number(page.TOTAL_REGISTROS ?? out.length)) return out;
  }
}

const alive = (list: unknown): Row[] => (Array.isArray(list) ? list.filter((x: Row) => x?.EXCLUIDO !== 'S') : []);
const main_ = (list: Row[]) => list.find((x) => x.PRINCIPAL === 'S') ?? list[0];

/** Campos que o Alkord informa; os vazios ficam de fora. */
function fieldsOf(row: Row): Row {
  const address = main_(alive(row.ENDERECOS));
  const zip = digits(address?.CEP);
  const uf = text(address?.ESTADO?.SIGLA ?? address?.UF)?.toUpperCase();
  const ibge = digits(address?.CIDADE?.CODIGO_IBGE ?? address?.CIDADE?.IBGE ?? address?.CODIGO_IBGE);
  const phone = main_(alive(row.TELEFONES));
  const data: Row = {
    document: documentOf(row.DOCUMENTO),
    email: text(main_(alive(row.EMAILS))?.EMAIL),
    phone: text(phone?.TELEFONE ?? phone?.NUMERO),
    zipCode: zip.length === 8 ? zip : undefined,
    street: text(address?.ENDERECO ?? address?.LOGRADOURO),
    number: text(address?.NUMERO),
    district: text(address?.BAIRRO),
    city: text(address?.CIDADE?.NOME ?? (typeof address?.CIDADE === 'string' ? address.CIDADE : undefined)),
    state: uf && /^[A-Z]{2}$/.test(uf) ? uf : undefined,
    ibgeCode: ibge.length === 7 ? ibge : undefined,
  };
  for (const k of Object.keys(data)) if (data[k] === undefined) delete data[k];
  return data;
}

async function main() {
  const direct = new PrismaClient({ datasources: { db: { url: process.env.DIRECT_URL ?? process.env.DATABASE_URL } } });
  const tenants = await direct.tenant.findMany({ where: { name: { contains: tenantName, mode: 'insensitive' } }, select: { id: true, name: true } });
  if (tenants.length !== 1) throw new Error(`Esperava exatamente 1 empresa com "${tenantName}" no nome; encontrei ${tenants.length}: ${tenants.map((t) => t.name).join(' | ')}. Use MIGRATION_TENANT.`);
  const tenant = tenants[0];
  const owner = await direct.membership.findFirst({ where: { tenantId: tenant.id, role: { key: 'owner' } }, select: { userId: true } });
  await direct.$disconnect();
  if (!owner) throw new Error('A empresa não possui usuário proprietário.');

  const source = await fetchCustomers();
  const db = new PrismaService();
  await db.$connect();
  const ctx = { tenantId: tenant.id, userId: owner.userId };

  try {
    const { customers, links, sellers } = await db.withContext(ctx, async (tx) => ({
      customers: await tx.customer.findMany({ where: { tenantId: tenant.id } }),
      links: await tx.legacyImportRecord.findMany({ where: { tenantId: tenant.id, kind: 'ALKORD_CUSTOMER' }, select: { externalId: true, payload: true } }),
      sellers: await tx.salesperson.findMany({ where: { tenantId: tenant.id }, select: { id: true, name: true } }),
    }));
    const byId = new Map(customers.map((c) => [c.id, c]));
    const linkOf = new Map(links.map((l) => [l.externalId, (l.payload as Row | null)?.targetId as string | undefined]));
    const byDocument = new Map(customers.flatMap((c) => (documentOf(c.document) ? [[documentOf(c.document)!, c.id] as const] : [])));
    const byName = new Map<string, string[]>();
    for (const c of customers) byName.set(norm(c.name), [...(byName.get(norm(c.name)) ?? []), c.id]);

    // vendedores citados no Alkord
    const wanted = new Map<string, { name: string; customers: number }>();
    for (const row of source) {
      const name = text(row.RESPONSAVEL?.NOME ?? row.RESPONSAVEL?.APELIDO);
      if (!name || row.EXCLUIDO === 'S' || ignored.has(norm(name))) continue;
      const w = wanted.get(norm(name)) ?? { name, customers: 0 };
      w.customers++;
      wanted.set(norm(name), w);
    }
    const sellerId = new Map<string, string>();
    const sellerReport: Row[] = [];
    for (const [nameKey, w] of wanted) {
      const same = sellers.filter((s) => norm(s.name) === nameKey);
      let status = same.length === 1 ? 'já cadastrado' : same.length > 1 ? 'NOME REPETIDO no sistema (não vinculado)' : createSellers ? 'será cadastrado' : 'NÃO CADASTRADO (não vinculado)';
      if (same.length === 1) sellerId.set(nameKey, same[0].id);
      else if (!same.length && createSellers) {
        if (apply) { sellerId.set(nameKey, (await db.withContext(ctx, (tx) => tx.salesperson.create({ data: { tenantId: tenant.id, name: w.name } }))).id); status = 'cadastrado agora'; }
        else sellerId.set(nameKey, `novo:${nameKey}`);
      }
      sellerReport.push({ vendedor: w.name, clientesNoAlkord: w.customers, situacao: status });
    }

    const result = { criados: 0, completados: 0, semMudanca: 0, vinculados: 0, trocaramDeCarteira: 0, semResponsavelNoAlkord: 0, excluidosNoAlkordIgnorados: 0, ambiguosIgnorados: 0, errors: [] as string[] };
    const taken = new Set<string>(); // cada cliente do sistema casa com um só do Alkord
    const seenNewDocuments = new Set<string>();

    for (const row of source) {
      const code = String(row.CODIGO ?? '');
      const name = text(row.NOME);
      if (!code || !name) continue;
      const data = fieldsOf(row);
      let id = linkOf.get(code);
      if (!id || !byId.has(id)) id = data.document ? byDocument.get(data.document) : undefined;
      if (!id) {
        const same = (byName.get(norm(name)) ?? []).filter((x) => !taken.has(x) && (!data.document || !byId.get(x)!.document));
        if (same.length === 1) id = same[0];
        else if (same.length > 1) { result.ambiguosIgnorados++; continue; }
      }
      if (id && taken.has(id)) { result.ambiguosIgnorados++; continue; }
      if (!id && row.EXCLUIDO === 'S') { result.excluidosNoAlkordIgnorados++; continue; }
      if (!id && data.document && seenNewDocuments.has(data.document)) { result.ambiguosIgnorados++; continue; }

      const current = id ? byId.get(id)! : undefined;
      const responsible = norm(row.RESPONSAVEL?.NOME ?? row.RESPONSAVEL?.APELIDO);
      const salespersonId = row.EXCLUIDO === 'S' ? undefined : sellerId.get(responsible);
      if (!responsible) result.semResponsavelNoAlkord++;

      const changes: Row = {};
      if (current) {
        for (const [k, v] of Object.entries(data)) {
          if ((current as Row)[k]) continue;
          if (k === 'document' && byDocument.has(v)) continue;
          changes[k] = v;
        }
      }
      const link = salespersonId && salespersonId !== current?.salespersonId ? salespersonId : undefined;

      try {
        if (apply) {
          await db.withContext(ctx, async (tx) => {
            let targetId = id;
            const portfolio = link ? { salespersonId: link } : {};
            if (!current) {
              const kind = data.document ? (data.document.length === 11 ? 'PF' : 'PJ') : row.TIPO_PESSOA === 'F' ? 'PF' : 'PJ';
              targetId = (await tx.customer.create({ data: { tenantId: tenant.id, name, kind, ...data, ...portfolio } })).id;
            } else if (link || Object.keys(changes).length) {
              await tx.customer.update({ where: { id: current.id }, data: { ...changes, ...portfolio } });
            }
            await tx.legacyImportRecord.upsert({
              where: { tenantId_kind_externalId: { tenantId: tenant.id, kind: 'ALKORD_CUSTOMER', externalId: code } },
              create: { tenantId: tenant.id, externalId: code, kind: 'ALKORD_CUSTOMER', description: name, payload: { sourceId: Number(code), targetId: targetId! } },
              update: {},
            });
          });
        }
        if (id) taken.add(id);
        if (data.document) { seenNewDocuments.add(data.document); if (id && changes.document) byDocument.set(data.document, id); }
        if (!current) result.criados++;
        else if (Object.keys(changes).length) result.completados++;
        else result.semMudanca++;
        if (link) { result.vinculados++; if (current?.salespersonId) result.trocaramDeCarteira++; }
      } catch (e) {
        result.errors.push(`Alkord ${code}: ${(e as Error).message.split('\n').pop()}`);
      }
    }

    console.log(JSON.stringify({ modo: apply ? 'GRAVADO' : 'SIMULAÇÃO (nada foi gravado; use --apply)', empresa: tenant.name, clientesNoSistema: customers.length, clientesNoAlkord: source.length, vendedores: sellerReport, ...result, errors: result.errors.slice(0, 20), totalErros: result.errors.length }, null, 2));
  } finally {
    await db.$disconnect();
  }
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; });
