// Motor fiscal: seleciona a regra APROVADA e vigente cadastrada pelo próprio tenant e aplica seus parâmetros.
// O sistema NÃO traz alíquotas, CSTs ou CFOPs pré-cadastrados: sem regra aprovada o resultado é uma PENDÊNCIA, nunca um palpite.
// Puro e determinístico: mesmas entradas + mesmas versões de regra = mesma saída (reprodutível).

export const ENGINE_VERSION = '1.3.0';

export type Operation = 'PURCHASE' | 'SALE' | 'RETURN_SALE' | 'RETURN_PURCHASE' | 'TRANSFER' | 'OTHER';

export interface TaxParam {
  cst?: string;
  csosn?: string;
  /** Classificação tributária oficial do IBS/CBS (cClassTrib, 6 dígitos). */
  classCode?: string;
  ratePct?: number;
  baseReductionPct?: number;
  /** PERCENT (padrão) é calculado; ST/DIFAL/FCP exigem base específica e ainda não são calculados pelo motor. */
  kind?: 'PERCENT' | 'ST' | 'DIFAL' | 'FCP';
}

export interface RuleConfig {
  cfop?: string;
  includeFreightInBase?: boolean;
  /** Chaves livres por tributo (ICMS, IPI, PIS, COFINS, e os da transição IBS/CBS quando regulamentados). */
  taxes: Record<string, TaxParam>;
}

export interface RuleCandidate {
  ruleId: string;
  name: string;
  operation: Operation;
  originUf: string | null;
  destUf: string | null;
  ncmPrefix: string | null;
  regime: string | null;
  productOrigin: number | null;
  recipientKind: string | null;
  priority: number;
  version: { id: string; version: number; validFrom: Date; validTo: Date | null; config: RuleConfig; sourceReference: string };
}

export interface EngineItem {
  key: string;
  ncm: string | null;
  productOrigin?: number | null;
  value: number;
  freight?: number;
  discount?: number;
}

export interface EngineInput {
  operation: Operation;
  date: Date;
  originUf: string | null;
  destUf: string | null;
  regime: string | null;
  recipientKind?: string | null;
  /** Venda interestadual a consumidor final não contribuinte: exige o DIFAL da UF de destino. */
  nonContributorInterstate?: boolean;
  /** Destinatário consumidor final: o ICMS incide também sobre o IPI. Sem a informação, assume consumidor final. */
  finalConsumer?: boolean;
  /** NFC-e (modelo 65) não destaca IPI: a regra pode ter IPI (vale para a NF-e) e ele é ignorado; o valor do item fica inteiro como produto. */
  noIpi?: boolean;
  items: EngineItem[];
}

/**
 * IPI INCLUSO no preço de venda: o valor do item já contém o IPI, então separa produto líquido + IPI = valor do item.
 * ipi = líquido × (1 − redução) × alíquota  →  líquido = valor ÷ (1 + (1 − redução) × alíquota).
 */
export function ipiIncluded(value: number, ratePct: number, baseReductionPct = 0): { net: number; base: number; amount: number } {
  const factor = (1 - baseReductionPct / 100) * (ratePct / 100);
  if (value <= 0 || factor <= 0) return { net: round2(value), base: round2(value * (1 - baseReductionPct / 100)), amount: 0 };
  const net0 = value / (1 + factor);
  const base = round2(net0 * (1 - baseReductionPct / 100));
  const amount = round2((cents(base) * ratePct) / 10000);
  return { net: round2(value - amount), base, amount };
}

export interface FederalTaxDefaults {
  companyId: string;
  regime: string;
  pisRate: number;
  cofinsRate: number;
  icmsByUf: { uf: string; cst: string; ratePct?: number; difalInternalPct?: number; difalInterPct?: number; fcpPct?: number }[];
}

export interface Pendency { code: 'NO_RULE' | 'AMBIGUOUS_RULE' | 'UNSUPPORTED_TAX' | 'MISSING_DATA'; itemKey?: string; message: string }

export interface TaxAmount { cst?: string; csosn?: string; classCode?: string; base: number; ratePct: number; amount: number }

/** Partilha do ICMS devida à UF de destino (grupo ICMSUFDest da NF-e). */
export interface Difal { base: number; internalPct: number; interPct: number; fcpPct: number; amount: number; fcpAmount: number }

export interface ItemResult {
  difal?: Difal;
  key: string;
  ruleVersionId: string | null;
  cfop: string | null;
  taxes: Record<string, TaxAmount>;
  totalTax: number;
}

export interface EngineOutput {
  engineVersion: string;
  items: ItemResult[];
  totals: Record<string, number>;
  rulesUsed: { ruleId: string; name: string; versionId: string; version: number; validFrom: string; validTo: string | null; sourceReference: string }[];
  pendencies: Pendency[];
  ready: boolean; // true somente se TODOS os itens foram calculados sem pendência
}

const round2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;
const cents = (v: number) => Math.round(v * 100);

function inVigency(v: RuleCandidate['version'], d: Date) {
  return v.validFrom <= d && (!v.validTo || v.validTo >= d);
}

function matches(r: RuleCandidate, i: EngineInput, item: EngineItem): boolean {
  return (
    r.operation === i.operation &&
    (!r.originUf || r.originUf === i.originUf) &&
    (!r.destUf || r.destUf === i.destUf) &&
    (!r.regime || r.regime === i.regime) &&
    (!r.recipientKind || r.recipientKind === (i.recipientKind ?? null)) &&
    (r.productOrigin === null || r.productOrigin === (item.productOrigin ?? null)) &&
    (!r.ncmPrefix || (item.ncm ?? '').startsWith(r.ncmPrefix)) &&
    inVigency(r.version, i.date)
  );
}

const specificity = (r: RuleCandidate) =>
  [r.originUf, r.destUf, r.regime, r.recipientKind].filter(Boolean).length + (r.productOrigin !== null ? 1 : 0) + (r.ncmPrefix ? 1 + r.ncmPrefix.length / 100 : 0);

export function calculate(input: EngineInput, rules: RuleCandidate[], federal?: FederalTaxDefaults): EngineOutput {
  let defaults: RuleCandidate | undefined;
  if (federal) {
    const icms = federal.icmsByUf.find((x) => x.uf.toUpperCase() === (input.destUf ?? '').toUpperCase());
    const icmsCode = icms?.cst.trim();
    const taxes: Record<string, TaxParam> = {
      PIS: { ratePct: federal.pisRate }, COFINS: { ratePct: federal.cofinsRate },
      ...(icms && icmsCode ? { ICMS: { ratePct: icms.ratePct ?? 0, ...(icmsCode.length === 3 ? { csosn: icmsCode } : { cst: icmsCode }) } } : {}),
    };
    defaults = {
      ruleId: `federal-tax-config:${federal.companyId}`, name: 'Configuração do menu Impostos', operation: input.operation,
      // O regime já foi validado na tela Impostos; não bloqueie por divergência
      // de cadastro antigo entre empresa e estabelecimento.
      originUf: null, destUf: input.destUf, ncmPrefix: null, regime: null, productOrigin: null, recipientKind: null, priority: 999,
      version: { id: `federal-tax-config:${federal.companyId}`, version: 1, validFrom: new Date(0), validTo: null, config: { taxes }, sourceReference: 'Fiscal > Impostos' },
    };
  }
  const pendencies: Pendency[] = [];
  const used = new Map<string, EngineOutput['rulesUsed'][number]>();
  const totals: Record<string, number> = {};
  const results: ItemResult[] = [];

  if (!input.originUf || !input.destUf) pendencies.push({ code: 'MISSING_DATA', message: 'UF de origem e de destino são necessárias para selecionar a regra.' });

  for (const item of input.items) {
    const empty: ItemResult = { key: item.key, ruleVersionId: null, cfop: null, taxes: {}, totalTax: 0 };
    if (!item.ncm) { pendencies.push({ code: 'MISSING_DATA', itemKey: item.key, message: 'Item sem NCM: cadastre a classificação fiscal.' }); results.push(empty); continue; }

    const cands = rules.filter((r) => matches(r, input, item)).sort((a, b) => b.priority - a.priority || specificity(b) - specificity(a));
    if (!cands.length && defaults) cands.push(defaults);
    if (!cands.length) {
      pendencies.push({ code: 'NO_RULE', itemKey: item.key, message: `Nenhuma regra aprovada e vigente para ${input.operation} ${input.originUf ?? '?'}→${input.destUf ?? '?'} NCM ${item.ncm}. Cadastre e aprove a regra fiscal.` });
      results.push(empty);
      continue;
    }
    if (cands.length > 1 && cands[0].priority === cands[1].priority && specificity(cands[0]) === specificity(cands[1])) {
      pendencies.push({ code: 'AMBIGUOUS_RULE', itemKey: item.key, message: `Mais de uma regra igualmente específica ("${cands[0].name}" e "${cands[1].name}"): ajuste prioridade ou escopo.` });
      results.push(empty);
      continue;
    }

    const rule = cands[0];
    const cfg = rule.version.config;
    const res: ItemResult = { key: item.key, ruleVersionId: rule.version.id, cfop: cfg.cfop ?? null, taxes: {}, totalTax: 0 };
    let blocked = false;
    const taxes = { ...defaults?.version.config.taxes, ...cfg.taxes };
    // O ICMS por UF é o padrão escolhido no menu Impostos. Um código de
    // família diferente do regime do emitente não pode substituir esse padrão.
    const defaultIcms = defaults?.version.config.taxes?.ICMS;
    const ruleIcms = cfg.taxes?.ICMS;
    const simple = input.regime === 'SIMPLES_NACIONAL' || input.regime === 'MEI';
    const matchesIcmsRegime = (tax?: TaxParam) => simple ? /^\d{3}$/.test(tax?.csosn?.trim() ?? '') : /^\d{2}$/.test(tax?.cst?.trim() ?? '');
    if (defaultIcms && matchesIcmsRegime(defaultIcms) && !matchesIcmsRegime(ruleIcms)) taxes.ICMS = defaultIcms;
    if (input.noIpi) delete taxes.IPI;
    // IPI incluso no preço: separado do valor do produto (sem o frete, que não faz parte do preço do item).
    const ipiP = taxes.IPI && (taxes.IPI.kind ?? 'PERCENT') === 'PERCENT' && (taxes.IPI.ratePct ?? 0) > 0 ? taxes.IPI : undefined;
    const ipi = ipiP ? ipiIncluded(item.value - (item.discount ?? 0), ipiP.ratePct ?? 0, ipiP.baseReductionPct ?? 0) : undefined;
    for (const [code, p] of Object.entries(taxes)) {
      if ((p.kind ?? 'PERCENT') !== 'PERCENT') {
        pendencies.push({ code: 'UNSUPPORTED_TAX', itemKey: item.key, message: `${code} (${p.kind}) exige base ou margem específica e ainda não é calculado pelo motor.` });
        blocked = true;
        continue;
      }
      if (code === 'IPI' && ipi) {
        res.taxes.IPI = { ...(p.cst ? { cst: p.cst } : {}), base: ipi.base, ratePct: p.ratePct ?? 0, amount: ipi.amount };
        res.totalTax = round2(res.totalTax + ipi.amount);
        totals.IPI = round2((totals.IPI ?? 0) + ipi.amount);
        continue;
      }
      // Com IPI incluso, a base dos demais tributos é o produto líquido; o ICMS de consumidor final continua sobre o valor com IPI.
      const ipiOut = ipi && !(code === 'ICMS' && input.finalConsumer !== false) ? ipi.amount : 0;
      const gross = item.value - (item.discount ?? 0) - ipiOut + (cfg.includeFreightInBase ? item.freight ?? 0 : 0);
      const base = round2(gross * (1 - (p.baseReductionPct ?? 0) / 100));
      const rate = p.ratePct ?? 0;
      const amount = round2((cents(base) * rate) / 10000);
      res.taxes[code] = { ...(p.cst ? { cst: p.cst } : {}), ...(p.csosn ? { csosn: p.csosn } : {}), ...(p.classCode ? { classCode: p.classCode } : {}), base, ratePct: rate, amount };
      res.totalTax = round2(res.totalTax + amount);
      totals[code] = round2((totals[code] ?? 0) + amount);
    }
    // Simples Nacional/MEI não recolhem o DIFAL nestas vendas.
    if (input.nonContributorInterstate && !simple) {
      const row = federal?.icmsByUf.find((x) => x.uf.toUpperCase() === (input.destUf ?? '').toUpperCase());
      if (row?.difalInternalPct === undefined || row.difalInterPct === undefined) {
        pendencies.push({ code: 'MISSING_DATA', itemKey: item.key, message: `Venda para fora do estado a consumidor final: cadastre o DIFAL de ${input.destUf} (alíquota interna e interestadual) em Impostos → ICMS por Estado.` });
        blocked = true;
      } else {
        // produto importado (origem 1, 2, 3 ou 8) usa a alíquota interestadual de 4%
        const interPct = [1, 2, 3, 8].includes(item.productOrigin ?? 0) ? 4 : row.difalInterPct;
        const base = round2(item.value - (item.discount ?? 0) + (item.freight ?? 0));
        const fcpPct = row.fcpPct ?? 0;
        res.difal = { base, internalPct: row.difalInternalPct, interPct, fcpPct, amount: round2((cents(base) * Math.max(0, row.difalInternalPct - interPct)) / 10000), fcpAmount: round2((cents(base) * fcpPct) / 10000) };
        totals.DIFAL = round2((totals.DIFAL ?? 0) + res.difal.amount);
        if (fcpPct) totals.FCP_DEST = round2((totals.FCP_DEST ?? 0) + res.difal.fcpAmount);
      }
    }
    results.push(res);
    if (!blocked) {
      used.set(rule.version.id, {
        ruleId: rule.ruleId, name: rule.name, versionId: rule.version.id, version: rule.version.version, validFrom: rule.version.validFrom.toISOString(),
        validTo: rule.version.validTo?.toISOString() ?? null, sourceReference: rule.version.sourceReference,
      });
    }
  }

  return {
    engineVersion: ENGINE_VERSION, items: results, totals, rulesUsed: [...used.values()], pendencies,
    ready: pendencies.length === 0 && results.every((r) => r.ruleVersionId !== null),
  };
}
