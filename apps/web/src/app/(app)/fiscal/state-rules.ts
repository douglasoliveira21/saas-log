import { UFS } from '@/components/fields';
import { interstateRate } from '../impostos/uf-rates';

export interface TaxParamInput { ratePct?: number; cst?: string; csosn?: string; classCode?: string; baseReductionPct?: number }
export interface RuleTemplate { name: string; operation: string; originUf: string; ncmPrefix?: string; regime?: string; cfop: string; includeFreightInBase: boolean; taxes: Record<string, TaxParamInput> }
export interface GeneratedRule { destUf: string; name: string; cfop: string; taxes: Record<string, TaxParamInput> }

/**
 * A partir de uma regra de venda DENTRO do estado (CFOP 5xxx), monta uma regra por UF de destino:
 * - mesma UF: a regra como foi digitada;
 * - outras UFs: CFOP 6xxx e, no ICMS de regime normal (CST de 2 dígitos), a alíquota interestadual (12% ou 7%).
 * CSOSN do Simples, IPI, PIS, COFINS e IBS/CBS são copiados iguais. O DIFAL continua vindo do menu Impostos.
 */
export function buildStateRules(t: RuleTemplate): GeneratedRule[] {
  const origin = t.originUf.toUpperCase();
  if (!UFS.includes(origin)) throw new Error('Informe a UF de origem (ex.: MG) para gerar as regras de todos os estados.');
  if (!/^5\d{3}$/.test(t.cfop)) throw new Error('Para gerar todos os estados, informe o CFOP de venda dentro do estado (começa com 5, ex.: 5102). Nas outras UFs ele vira 6xxx.');
  return UFS.map((uf) => {
    if (uf === origin) return { destUf: uf, name: `${t.name} — ${origin}→${uf}`, cfop: t.cfop, taxes: t.taxes };
    const taxes: Record<string, TaxParamInput> = { ...t.taxes };
    const icms = taxes.ICMS;
    if (icms?.cst && /^\d{2}$/.test(icms.cst) && icms.ratePct !== undefined) taxes.ICMS = { ...icms, ratePct: interstateRate(origin, uf) };
    return { destUf: uf, name: `${t.name} — ${origin}→${uf}`, cfop: `6${t.cfop.slice(1)}`, taxes };
  });
}
