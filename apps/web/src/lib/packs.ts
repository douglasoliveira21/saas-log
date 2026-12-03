/**
 * Venda por caixa fechada ou por unidade.
 * Regra: quando a unidade de venda do produto é CX e ele tem "unidades por caixa", o preço cadastrado é o da CAIXA fechada
 * e o preço de cada unidade é esse valor dividido pela quantidade (arredondado em centavos).
 */
export interface PackProduct { saleUnit?: string | null; unitsPerBox?: number | null; suggestedPrice: string | null; wholesalePrice?: string | null }
export type SellMode = 'UNIT' | 'PACK';

export const isPackProduct = (p: Pick<PackProduct, 'saleUnit' | 'unitsPerBox'> | undefined | null): boolean => !!p && p.saleUnit === 'CX' && (p.unitsPerBox ?? 0) >= 2;

/** Preço da tabela (varejo/atacado) como número; atacado sem preço cai no varejo. */
export function boxOrBasePrice(p: PackProduct, table: string): number | null {
  const v = table === 'WHOLESALE' && p.wholesalePrice ? p.wholesalePrice : p.suggestedPrice;
  return v == null || v === '' ? null : Number(v);
}

export const unitFromBox = (box: number, per: number): number => Math.round((box / per) * 100) / 100;

/** Preços de tabela de um produto: `box` (se vendido em caixa) e `unit` (por unidade). */
export function tablePrices(p: PackProduct, table: string): { box: number | null; unit: number | null; per: number | null } {
  const base = boxOrBasePrice(p, table);
  if (base === null) return { box: null, unit: null, per: null };
  if (!isPackProduct(p)) return { box: null, unit: base, per: null };
  const per = p.unitsPerBox as number;
  return { box: base, unit: unitFromBox(base, per), per };
}

/** Preço de tabela da linha conforme o modo escolhido (texto, para preencher o campo). */
export function linePrice(p: PackProduct | undefined, table: string, mode: SellMode): string {
  if (!p) return '';
  const t = tablePrices(p, table);
  const v = mode === 'PACK' ? t.box : t.unit;
  return v === null ? '' : String(v);
}

export const brlNum = (n: number) => n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

/** Só informativo: quanto sai cada unidade dentro do pacote ("≈ R$ 1,20 por unidade (50 no pacote)"). Vazio se não se aplica. */
export function perUnitInfo(units: number | null | undefined, price: number | null | undefined): string {
  if (!units || units < 2 || !price || !Number.isFinite(price)) return '';
  return `≈ ${brlNum(price / units)} por unidade (${units} no pacote)`;
}
