/**
 * Cria as regras fiscais de VENDA a partir do que o Alkord emitiu (CFOP 5102 e 5405 dentro do estado):
 * - regra geral para as 27 UFs (dentro do estado como no Alkord; fora: CFOP 6102 e ICMS interestadual 12%/7%);
 * - uma regra por NCM quando o Alkord emitiu aquele NCM diferente da geral (ex.: ST: CFOP 5405, CST 60, PIS/COFINS 05).
 *
 *   ALKORD_APP_KEY=... ALKORD_APP_SECRET=... npx tsx scripts/alkord-rules.ts             (SIMULA: não grava nada)
 *   ... scripts/alkord-rules.ts --apply                                                  (cria as regras aguardando aprovação)
 *   ... scripts/alkord-rules.ts --apply --approve                                        (cria e já aprova, menos as marcadas para revisar)
 *
 * Não mexe em regra que já existe: se já houver regra ativa de venda com a mesma origem, destino e NCM, aquela fica de fora.
 * Bonificação (5910), venda fora do estabelecimento (5104) e outras operações não entram. Variável opcional: MIGRATION_TENANT (padrão GEBER).
 */
import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { loadEnv } from '../src/config/app.config';
import { validateRuleConfig } from '../src/fiscal/tax-rules.service';
import { proposeRules, ruleReport } from '../src/fiscal/xml-rules';
import { alkordInvoices } from './alkord-api';

loadEnv();

const key = process.env.ALKORD_APP_KEY;
const secret = process.env.ALKORD_APP_SECRET;
const tenantName = process.env.MIGRATION_TENANT ?? 'GEBER';
const apply = process.argv.includes('--apply');
const approve = process.argv.includes('--approve');
const SOURCE = 'Notas emitidas pelo Alkord (combinação mais usada) — conferir com o contador';

async function main() {
  if (!key || !secret) throw new Error('Defina ALKORD_APP_KEY e ALKORD_APP_SECRET no ambiente (não grave as chaves em arquivos).');
  const direct = new PrismaClient({ datasources: { db: { url: process.env.DIRECT_URL ?? process.env.DATABASE_URL } } });
  const tenants = await direct.tenant.findMany({ where: { name: { contains: tenantName, mode: 'insensitive' } }, select: { id: true, name: true } });
  if (tenants.length !== 1) throw new Error(`Esperava exatamente 1 empresa com "${tenantName}" no nome; encontrei ${tenants.length}. Use MIGRATION_TENANT.`);
  const tenant = tenants[0];
  const owner = await direct.membership.findFirst({ where: { tenantId: tenant.id, role: { key: 'owner' } }, select: { userId: true } });
  await direct.$disconnect();
  if (!owner) throw new Error('A empresa não possui usuário proprietário.');

  const report = ruleReport(await alkordInvoices(key, secret));
  const origins = new Map<string, number>();
  for (const c of report.combos) origins.set(c.ufOrigem, (origins.get(c.ufOrigem) ?? 0) + c.items);
  const originUf = [...origins].sort((a, b) => b[1] - a[1])[0]?.[0];
  if (!originUf) throw new Error('Nenhuma nota de venda encontrada no Alkord.');
  const proposals = proposeRules(report.combos, originUf);
  if (!proposals.length) throw new Error(`Nenhuma venda com CFOP 5102 dentro de ${originUf} encontrada nas notas do Alkord.`);

  const db = new PrismaService();
  await db.$connect();
  const ctx = { tenantId: tenant.id, userId: owner.userId };
  const res = { criadas: 0, aprovadas: 0, aguardandoAprovacao: [] as string[], jaExistiam: [] as string[], regras: [] as string[] };
  // vale para notas de hoje em diante (e para as do ano, caso alguma seja recalculada)
  const validFrom = new Date(Date.UTC(new Date().getUTCFullYear(), 0, 1));
  try {
    const existing = await db.withContext(ctx, (tx) => tx.taxRule.findMany({ where: { tenantId: tenant.id, active: true, operation: 'SALE' } }));
    const taken = new Set(existing.filter((r) => !r.regime && r.productOrigin === null && !r.recipientKind).map((r) => `${r.originUf}|${r.destUf}|${r.ncmPrefix ?? ''}`));
    for (const p of proposals) {
      const taxes = Object.entries(p.taxes).map(([code, t]) => `${code} ${t.cst ?? t.csosn}${t.ratePct ? ` ${t.ratePct}%` : ''}`).join(', ');
      const line = `${p.name}: CFOP ${p.cfop} · ${taxes}${p.items ? ` · ${p.items} itens no Alkord` : ''}${p.warnings.length ? ` · ATENÇÃO: ${p.warnings.join('; ')}` : ''}`;
      if (taken.has(`${p.originUf}|${p.destUf}|${p.ncmPrefix ?? ''}`)) { res.jaExistiam.push(p.name); continue; }
      const config = validateRuleConfig({ cfop: p.cfop, includeFreightInBase: false, taxes: p.taxes });
      const approveThis = approve && !p.needsReview;
      res.criadas++;
      if (approveThis) res.aprovadas++; else res.aguardandoAprovacao.push(p.name);
      res.regras.push(line);
      if (!apply) continue;
      await db.withContext(ctx, async (tx) => {
        const rule = await tx.taxRule.create({ data: { tenantId: tenant.id, name: p.name, operation: 'SALE', originUf: p.originUf, destUf: p.destUf, ncmPrefix: p.ncmPrefix, createdById: owner.userId } });
        const v = await tx.taxRuleVersion.create({
          data: {
            tenantId: tenant.id, ruleId: rule.id, version: 1, validFrom, config: config as unknown as Prisma.InputJsonValue, sourceReference: SOURCE, createdById: owner.userId,
            status: approveThis ? 'APPROVED' : 'PENDING_APPROVAL', ...(approveThis ? { approvedById: owner.userId, approvedAt: new Date() } : {}),
          },
        });
        await tx.auditLog.create({ data: { tenantId: tenant.id, userId: owner.userId, action: 'tax_rule.created', entity: 'tax_rule', entityId: rule.id, metadata: { name: rule.name, versionId: v.id, source: 'Alkord', script: 'alkord-rules' } } });
        if (approveThis) await tx.auditLog.create({ data: { tenantId: tenant.id, userId: owner.userId, action: 'tax_rule.approved', entity: 'tax_rule_version', entityId: v.id, metadata: { ruleId: rule.id, version: 1, script: 'alkord-rules' } } });
      });
    }
  } finally { await db.$disconnect(); }
  console.log(JSON.stringify({ modo: apply ? 'GRAVADO' : 'SIMULAÇÃO (nada foi gravado; use --apply)', empresa: tenant.name, ufOrigem: originUf, notasUsadas: report.used, ...res }, null, 2));
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; });
