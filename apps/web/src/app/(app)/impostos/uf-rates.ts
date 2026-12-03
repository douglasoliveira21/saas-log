/**
 * Alíquotas de REFERÊNCIA para agilizar o cadastro (pesquisa em dez/2026 em tabelas comerciais, com dados de abr–ago/2026).
 * São as alíquotas gerais: produtos como cigarro e bebida costumam ter outras. O usuário confere antes de salvar.
 */
export const INTERNAL_RATE: Record<string, number> = {
  AC: 19, AL: 20.5, AM: 20, AP: 18, BA: 20.5, CE: 20, DF: 20, ES: 17, GO: 19, MA: 23, MG: 18, MS: 17, MT: 17, PA: 19,
  PB: 20, PE: 20.5, PI: 22.5, PR: 19.5, RJ: 20, RN: 20, RO: 19.5, RR: 20, RS: 17, SC: 17, SE: 19, SP: 18, TO: 20,
};
/**
 * FCP de referência. Em muitos estados ele só incide sobre alguns produtos: o usuário confere e apaga onde não se aplica.
 * AC, AP, PA e SC ficam em branco (a pesquisa não encontrou fundo).
 */
const FCP_RATE: Record<string, number> = {
  AL: 1, AM: 2, BA: 2, CE: 2, DF: 2, ES: 2, GO: 2, MA: 2, MG: 2, MS: 2, MT: 2, PB: 2, PE: 2, PI: 2, PR: 2, RJ: 2,
  RN: 2, RO: 2, RR: 2, RS: 2, SE: 1, SP: 2, TO: 2,
};

const SOUTH_SOUTHEAST = ['MG', 'PR', 'RJ', 'RS', 'SC', 'SP']; // sem o ES

/** Alíquota interestadual (produto nacional): 7% do Sul/Sudeste para Norte, Nordeste, Centro-Oeste e ES; senão 12%. */
export const interstateRate = (from: string, to: string) => (SOUTH_SOUTHEAST.includes(from) && !SOUTH_SOUTHEAST.includes(to) ? 7 : 12);

export interface IcmsRow { uf: string; cst: string; ratePct?: number; difalInternalPct?: number; difalInterPct?: number; fcpPct?: number }

/** Acrescenta os estados que faltam e completa só os campos vazios; o que já foi digitado não muda. */
export function fillAllStates(rows: IcmsRow[], originUf: string, simple: boolean): IcmsRow[] {
  const cst = simple ? '102' : '00';
  const fill = (row: IcmsRow): IcmsRow => {
    if (row.uf === originUf) return row;
    const inter = interstateRate(originUf, row.uf);
    return {
      ...row,
      cst: row.cst || cst,
      ...(simple ? {} : {
        ratePct: row.ratePct ?? inter,
        difalInternalPct: row.difalInternalPct ?? INTERNAL_RATE[row.uf],
        difalInterPct: row.difalInterPct ?? inter,
        fcpPct: row.fcpPct ?? FCP_RATE[row.uf],
      }),
    };
  };
  const missing = Object.keys(INTERNAL_RATE).filter((uf) => uf !== originUf && !rows.some((r) => r.uf === uf));
  return [...rows, ...missing.map((uf) => ({ uf, cst: '' }))].map(fill);
}
