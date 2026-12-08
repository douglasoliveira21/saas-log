import { XMLParser } from 'fast-xml-parser';
import { supportedContributionCst } from './sefaz/nfe-builder';

// Levanta, a partir de XMLs de notas JÁ AUTORIZADAS (ex.: emitidas pelo sistema anterior), quais CFOP e tributos foram aplicados
// por NCM e UF. É só um retrato do que foi emitido: não cria nem aprova regra, e quem valida é o contador.

type Obj = Record<string, any>;
const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', removeNSPrefix: true, parseTagValue: false, trimValues: true, isArray: (n) => n === 'det' });
const str = (v: unknown) => (v === undefined || v === null ? '' : String(v));
const rate = (v: unknown) => (str(v) === '' ? '' : String(Number(v)));
const group = (g: unknown): Obj => (g && typeof g === 'object' ? ((Object.values(g as Obj).find((v) => v && typeof v === 'object') as Obj) ?? (g as Obj)) : {});

const ICMS_SUPPORTED = ['102', '103', '300', '400', '500', '00', '40', '41', '50', '60'];

export const RULE_FIELDS = ['modelo', 'ufOrigem', 'ufDestino', 'ncm', 'cest', 'origem', 'cfop', 'icms', 'icmsAliq', 'pisCst', 'pisAliq', 'cofinsCst', 'cofinsAliq', 'ipiCst', 'ipiAliq'] as const;
export type RuleCombo = Record<(typeof RULE_FIELDS)[number], string> & { items: number; notes: number; lastIssued: string; example: string };

export interface RuleReport {
  read: number;
  used: number;
  /** Ignoradas por não serem venda em produção (devolução, entrada, homologação) ou XML ilegível. */
  skipped: number;
  combos: RuleCombo[];
  /** Mesmo modelo, UF e NCM com CFOP ou ICMS diferentes: a regra por NCM não separa sozinha. */
  conflicts: string[];
  unsupported: string[];
}

export function ruleReport(xmls: Iterable<string>): RuleReport {
  const combos = new Map<string, RuleCombo & { keys: Set<string> }>();
  let read = 0; let used = 0;
  for (const xml of xmls) {
    read++;
    let inf: Obj | undefined;
    try {
      const doc = /<!DOCTYPE|<!ENTITY/i.test(xml) ? {} : (parser.parse(xml) as Obj);
      inf = ((doc.nfeProc ?? doc).NFe as Obj | undefined)?.infNFe;
    } catch { inf = undefined; }
    const ide: Obj = inf?.ide ?? {};
    // só venda (saída, finalidade normal) com valor fiscal
    if (!inf || str(ide.tpNF) === '0' || (str(ide.finNFe) || '1') !== '1' || str(ide.tpAmb) === '2') continue;
    used++;
    const key = str(inf['@_Id']).replace(/^NFe/i, '');
    const ufOrigem = str(inf.emit?.enderEmit?.UF);
    const issued = str(ide.dhEmi ?? ide.dEmi).slice(0, 10);
    for (const d of (inf.det ?? []) as Obj[]) {
      const p: Obj = d.prod ?? {}; const imp: Obj = d.imposto ?? {};
      const icms = group(imp.ICMS); const pis = group(imp.PIS); const cofins = group(imp.COFINS);
      const ipi: Obj = imp.IPI?.IPITrib ?? imp.IPI?.IPINT ?? {};
      const row = {
        modelo: str(ide.mod), ufOrigem, ufDestino: str(inf.dest?.enderDest?.UF) || ufOrigem, ncm: str(p.NCM), cest: str(p.CEST), origem: str(icms.orig), cfop: str(p.CFOP),
        icms: str(icms.CSOSN || icms.CST), icmsAliq: rate(icms.pICMS), pisCst: str(pis.CST), pisAliq: rate(pis.pPIS), cofinsCst: str(cofins.CST), cofinsAliq: rate(cofins.pCOFINS), ipiCst: str(ipi.CST), ipiAliq: rate(ipi.pIPI),
      };
      const id = RULE_FIELDS.map((f) => row[f]).join('|');
      const c = combos.get(id) ?? { ...row, items: 0, notes: 0, lastIssued: '', example: key, keys: new Set<string>() };
      c.items++; c.keys.add(key); c.notes = c.keys.size;
      if (issued >= c.lastIssued) { c.lastIssued = issued; c.example = key; }
      combos.set(id, c);
    }
  }
  const list: RuleCombo[] = [...combos.values()].map(({ keys: _keys, ...c }) => c).sort((a, b) => a.ncm.localeCompare(b.ncm) || a.ufDestino.localeCompare(b.ufDestino) || b.items - a.items);

  const byScope = new Map<string, Set<string>>();
  for (const c of list) {
    const scope = `modelo ${c.modelo} ${c.ufOrigem}→${c.ufDestino} NCM ${c.ncm}`;
    byScope.set(scope, (byScope.get(scope) ?? new Set()).add(`CFOP ${c.cfop}/ICMS ${c.icms}`));
  }
  const unsupported = new Set<string>();
  for (const c of list) {
    if (c.icms && !ICMS_SUPPORTED.includes(c.icms)) unsupported.add(`ICMS ${c.icms}`);
    if (c.pisCst && !supportedContributionCst(c.pisCst)) unsupported.add(`PIS CST ${c.pisCst}`);
    if (c.cofinsCst && !supportedContributionCst(c.cofinsCst)) unsupported.add(`COFINS CST ${c.cofinsCst}`);
  }
  return {
    read, used, skipped: read - used, combos: list,
    conflicts: [...byScope].filter(([, v]) => v.size > 1).map(([k, v]) => `${k}: ${[...v].join(' e ')}`),
    unsupported: [...unsupported].sort(),
  };
}

/** CSV com ";" (abre direto no Excel em português). */
export const reportCsv = (r: RuleReport) => [
  [...RULE_FIELDS, 'itens', 'notas', 'ultimaEmissao', 'chaveExemplo'].join(';'),
  ...r.combos.map((c) => [...RULE_FIELDS.map((f) => c[f]), c.items, c.notes, c.lastIssued, `'${c.example}`].join(';')),
].join('\n');

export interface StRetainedSource { code: string; name: string; ncm: string; gtin: string | null; unit: string; issued: string; key: string; perUnit: { base: number; pct: number; substitute: number; value: number; fcpPct: number } }

/**
 * ICMS-ST cobrado antes (CST 60 / CSOSN 500) por produto, a partir das notas emitidas: da nota MAIS RECENTE de cada código,
 * valor do item ÷ quantidade = valor por unidade da nota. Itens sem base ou sem ICMS retido ficam de fora.
 */
/** O ICMS retido bate com base × (alíquota + FCP) − ICMS do substituto? (tolerância de 2%, mínimo 2 centavos por unidade) */
export const stRetainedConsistent = (u: StRetainedSource['perUnit']) => Math.abs(u.base * (u.pct + u.fcpPct) / 100 - u.substitute - u.value) <= Math.max(0.02, u.value * 0.02);

export function stRetainedFromXmls(xmls: Iterable<string>): Map<string, StRetainedSource> {
  const out = new Map<string, StRetainedSource>();
  const n = (v: unknown) => (str(v) === '' ? NaN : Number(v));
  const per = (v: number, q: number) => Math.round((v / q) * 10000) / 10000;
  for (const xml of xmls) {
    let inf: Obj | undefined;
    try { inf = /<!DOCTYPE|<!ENTITY/i.test(xml) ? undefined : ((parser.parse(xml) as Obj).nfeProc?.NFe ?? (parser.parse(xml) as Obj).NFe)?.infNFe; } catch { inf = undefined; }
    if (!inf || str(inf.ide?.tpAmb) === '2') continue;
    const issued = str(inf.ide?.dhEmi ?? inf.ide?.dEmi);
    const key = str(inf['@_Id']).replace(/^NFe/i, '');
    for (const d of (inf.det ?? []) as Obj[]) {
      const p: Obj = d.prod ?? {}; const icms = group(d.imposto?.ICMS);
      const code = str(p.cProd); const q = n(p.qCom);
      const base = n(icms.vBCSTRet); const pct = n(icms.pST); const value = n(icms.vICMSSTRet);
      // nota com o grupo zerado não serve de referência: vale a mais recente que trouxe valores
      if (!code || !(q > 0) || !(base > 0 && pct > 0 && value > 0) || !['60', '500'].includes(str(icms.CST || icms.CSOSN))) continue;
      const cur = out.get(code);
      if (cur && cur.issued > issued) continue;
      const ean = str(p.cEAN);
      out.set(code, {
        code, name: str(p.xProd), ncm: str(p.NCM), gtin: ean && ean.toUpperCase() !== 'SEM GTIN' ? ean : null, unit: str(p.uCom).toUpperCase(), issued, key,
        perUnit: { base: per(base, q), pct, substitute: per(Number.isFinite(n(icms.vICMSSubstituto)) ? n(icms.vICMSSubstituto) : 0, q), value: per(value, q), fcpPct: Number.isFinite(n(icms.pFCPSTRet)) ? n(icms.pFCPSTRet) : 0 },
      });
    }
  }
  return out;
}
