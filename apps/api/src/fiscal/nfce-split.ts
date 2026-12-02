/** Limite padrão de valor por cupom (NFC-e), em reais. Configurável por empresa (fiscal.nfceMaxValue); 0 desliga a divisão. */
export const DEFAULT_NFCE_MAX = 9999;

export interface SplitItem { index: number; quantity: number; totalCents: number }
export interface SplitPart { items: SplitItem[]; freightCents: number; totalCents: number }

export class SplitError extends Error {}

/** Quantidade interna em décimos de milésimo (4 casas, como a NF-e): evita erro de ponto flutuante ao somar frações. */
const Q = 10_000;

/**
 * Divide um pedido em cupons que não passam de `limitCents`. Trabalha em centavos (sem arredondamento de ponto flutuante):
 * cada unidade de um item custa `total/quantidade` (as sobras de centavo vão para as primeiras unidades) e as unidades são
 * distribuídas em ordem, de modo que a soma dos cupons é SEMPRE igual ao total do pedido. O frete vai no primeiro cupom.
 *
 * Quando UMA única unidade já custa mais que o limite, ela é FRACIONADA entre os cupons (por exemplo 0,5 + 0,5): a quantidade
 * de cada parte é proporcional ao valor (até 4 casas decimais, como permite a NF-e) e as partes somam exatamente 1 unidade e
 * exatamente o valor dela. Cada item aparece uma vez por cupom.
 */
export function splitForLimit(items: SplitItem[], freightCents: number, limitCents: number): SplitPart[] {
  if (!Number.isInteger(limitCents) || limitCents <= 0) throw new SplitError('Limite por cupom inválido.');
  if (freightCents >= limitCents) throw new SplitError('O frete sozinho já atinge o limite do cupom.');
  const parts: SplitPart[] = [];
  let cur: SplitPart = { items: [], freightCents, totalCents: freightCents };
  const close = () => { parts.push(cur); cur = { items: [], freightCents: 0, totalCents: 0 }; };
  /** Acrescenta ao cupom atual, juntando com a linha do mesmo item se ela já existir (uma linha por item e por cupom). */
  const put = (index: number, qtyQ: number, cents: number) => {
    const line = cur.items.find((x) => x.index === index);
    if (line) { line.quantity = Math.round(line.quantity * Q + qtyQ) / Q; line.totalCents += cents; } else cur.items.push({ index, quantity: qtyQ / Q, totalCents: cents });
    cur.totalCents += cents;
  };

  for (const it of items) {
    if (it.quantity <= 0 || it.totalCents < 0) throw new SplitError(`Item ${it.index} com quantidade ou valor inválido.`);
    const base = Math.floor(it.totalCents / it.quantity);
    const rem = it.totalCents - base * it.quantity;
    for (let k = 0; k < it.quantity; k++) {
      const unit = base + (k < rem ? 1 : 0);
      if (unit <= limitCents) {
        if (cur.totalCents + unit > limitCents) {
          if (!cur.items.length) throw new SplitError('O frete somado a uma unidade do item já passa do limite do cupom.');
          close();
        }
        put(it.index, Q, unit);
        continue;
      }
      // Uma unidade sozinha passa do limite: fraciona o VALOR dela entre os cupons.
      let left = unit; let leftQ = Q;
      const sliver = Math.max(1, Math.ceil(unit * 0.02)); // evita "fatias" minúsculas de centavos no fim de um cupom quase cheio
      while (left > 0) {
        const cap = limitCents - cur.totalCents;
        if (cap < Math.min(sliver, left)) {
          if (!cur.items.length) throw new SplitError('O frete já ocupa quase todo o limite do cupom.');
          close(); continue;
        }
        const v = Math.min(left, cap);
        const last = v === left;
        const q = last ? leftQ : Math.min(leftQ - 1, Math.max(1, Math.round((v / unit) * Q)));
        put(it.index, q, v);
        left -= v; leftQ -= q;
        if (left > 0) close();
      }
    }
  }
  if (cur.items.length || !parts.length) parts.push(cur);
  return parts;
}

/** Alguma parte tem quantidade fracionada (uma unidade foi dividida entre cupons)? */
export const hasFractions = (parts: SplitPart[]): boolean => parts.some((p) => p.items.some((i) => !Number.isInteger(i.quantity)));
