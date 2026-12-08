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
