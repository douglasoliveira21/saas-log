/** Casamento de produtos do Alkord com os já cadastrados (usado pelos scripts de importação). */
/** Nome comparável: sem acentos, maiúsculas e sem pontuação/espaços repetidos. */
export const norm = (v: unknown) => String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
/** Os nomes parecem o mesmo produto? (metade ou mais das palavras em comum) */
const similar = (a: string, b: string) => { const x = new Set(norm(a).split(' ')); const y = new Set(norm(b).split(' ')); const common = [...x].filter((w) => y.has(w)).length; return common / Math.max(x.size, y.size) >= 0.5; };

export interface Existing { id: string; sku: string; name: string; barcode: string | null }

/** Acha o produto já cadastrado. `conflict` = código igual mas nome diferente (não dá para saber se é o mesmo). */
export function matchProduct(code: number, name: string, barcode: string | undefined, list: Existing[], taken: Set<string>): { product?: Existing; by?: string; conflict?: Existing } {
  const free = list.filter((p) => !taken.has(p.id));
  const bySku = free.find((p) => p.sku.toUpperCase() === `ALKORD-${code}`);
  if (bySku) return { product: bySku, by: 'sku ALKORD' };
  const byBarcode = barcode ? free.find((p) => p.barcode === barcode) : undefined;
  if (byBarcode) return { product: byBarcode, by: 'código de barras' };
  const sameName = free.filter((p) => norm(p.name) === norm(name));
  if (sameName.length === 1) return { product: sameName[0], by: 'nome igual' };
  const byCode = free.find((p) => /^\d+$/.test(p.sku.trim()) && Number(p.sku) === code);
  if (byCode) return similar(byCode.name, name) ? { product: byCode, by: 'código + nome parecido' } : { conflict: byCode };
  return {};
}
