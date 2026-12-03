'use client';

import { Check, ChevronDown, ImageOff, Search } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Dialog } from '@/components/ui';
import { api } from '@/lib/api';
import { brlNum, isPackProduct, perUnitInfo, tablePrices } from '@/lib/packs';

export interface PickProduct { id: string; sku: string; name: string; suggestedPrice: string | null; wholesalePrice?: string | null; saleUnit?: string | null; unitsPerBox?: number | null; infoUnits?: number | null; images?: { id: string }[] }

/** Miniatura da foto principal (WebP leve, carregada só quando aparece na tela); sem foto, um ícone neutro. */
export function ProductThumb({ p, size, quality = 96 }: { p: PickProduct; size: number; quality?: number }) {
  const img = p.images?.[0];
  const [failed, setFailed] = useState(false);
  if (!img || failed) return <span className="pp-thumb pp-empty" style={{ width: size, height: size }} title="Produto sem foto"><ImageOff size={Math.max(14, Math.round(size * 0.4))} aria-hidden /></span>;
  // eslint-disable-next-line @next/next/no-img-element
  return <img className="pp-thumb" src={`/api/products/${p.id}/images/${img.id}/file?w=${quality}`} alt="" width={size} height={size} loading="lazy" decoding="async" onError={() => setFailed(true)} />;
}

/** Campo da linha do pedido: mostra o produto escolhido (foto, nome, código) e abre o pop-up de busca ao tocar. */
export function ProductField({ product, onOpen }: { product: PickProduct | undefined; onOpen: () => void }) {
  return (
    <button type="button" className="pf" onClick={onOpen} aria-haspopup="dialog" aria-label={product ? `Produto: ${product.name}. Tocar para trocar` : 'Escolher produto'}>
      {product ? <ProductThumb p={product} size={40} /> : <span className="pp-thumb pp-empty" style={{ width: 40, height: 40 }}><Search size={16} aria-hidden /></span>}
      <span className="pf-text">
        {product ? <><strong>{product.name}</strong><small>{product.sku}</small></> : <><strong className="pf-ph">Escolher produto…</strong><small>Toque para buscar com fotos</small></>}
      </span>
      <ChevronDown size={16} aria-hidden className="pf-chev" />
    </button>
  );
}

/**
 * Pop-up de busca de produtos: grade de cards com foto grande, nome, código e preço. Dá para marcar vários cards de uma vez
 * (ou "Selecionar todos da tela") e adicionar tudo ao pedido. Produtos que já estão em outra linha aparecem bloqueados.
 */
export function ProductSearchDialog({ initial, usedIds, table, onConfirm, onClose, single }: {
  initial: PickProduct[]; usedIds: Set<string>; table: string;
  onConfirm: (picked: PickProduct[]) => void; onClose: () => void; single?: boolean;
}) {
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<PickProduct[]>(initial.slice(0, 60));
  const [total, setTotal] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [chosen, setChosen] = useState<Map<string, PickProduct>>(new Map());

  useEffect(() => {
    const term = query.trim();
    const timer = setTimeout(() => {
      setLoading(true);
      api<{ items: PickProduct[]; total?: number }>(`/products?limit=60${term ? `&search=${encodeURIComponent(term)}` : ''}`)
        .then((r) => { setItems(r.items); setTotal(r.total ?? null); })
        .catch(() => setItems([]))
        .finally(() => setLoading(false));
    }, term ? 200 : 0);
    return () => clearTimeout(timer);
  }, [query]);

  const selectable = useMemo(() => items.filter((p) => !usedIds.has(p.id)), [items, usedIds]);
  const allOnScreen = selectable.length > 0 && selectable.every((p) => chosen.has(p.id));

  function toggle(p: PickProduct) {
    setChosen((cur) => {
      const next = new Map(single ? [] : cur);
      if (cur.has(p.id)) next.delete(p.id); else next.set(p.id, p);
      return next;
    });
  }
  function toggleAll() {
    setChosen((cur) => {
      const next = new Map(cur);
      if (allOnScreen) selectable.forEach((p) => next.delete(p.id)); else selectable.forEach((p) => next.set(p.id, p));
      return next;
    });
  }
  const n = chosen.size;

  return (
    <Dialog title="Escolher produtos" description={`Toque nos cards para marcar. Preços da tabela de ${table === 'WHOLESALE' ? 'atacado' : 'varejo'}.`} onClose={onClose} xl>
      <div className="ps">
        <div className="ps-bar">
          <label className="ps-search"><Search size={16} aria-hidden /><input type="search" aria-label="Buscar produto por nome ou código" placeholder="Buscar produto ou código…" value={query} onChange={(e) => setQuery(e.target.value)} autoComplete="off" /></label>
          {!single && selectable.length > 1 && <button type="button" className="btn sm" onClick={toggleAll}>{allOnScreen ? 'Desmarcar os da tela' : `Selecionar todos da tela (${selectable.length})`}</button>}
        </div>

        <div className="ps-grid" role="group" aria-label="Produtos encontrados" aria-busy={loading}>
          {items.map((p) => {
            const used = usedIds.has(p.id); const on = chosen.has(p.id); const tp = tablePrices(p, table); const pack = isPackProduct(p);
            return (
              <button type="button" key={p.id} role="checkbox" aria-checked={on} disabled={used} className={`ps-card${on ? ' on' : ''}${used ? ' used' : ''}`} onClick={() => toggle(p)}>
                <span className="ps-photo"><ProductThumb p={p} size={160} quality={256} /><span className="ps-check" aria-hidden>{on && <Check size={16} />}</span></span>
                <strong className="ps-name">{p.name}</strong>
                <small className="ps-sku">{p.sku}</small>
                <span className="ps-price">{used ? <span className="badge">Já no pedido</span> : pack && tp.box !== null ? <><span>{brlNum(tp.box)} <small>cx c/ {tp.per}</small></span><small className="ps-unit">{brlNum(tp.unit as number)} cada unidade</small></> : tp.unit !== null ? <>{brlNum(tp.unit)}{perUnitInfo(p.infoUnits, tp.unit) && <small className="ps-unit" style={{ display: 'block' }}>{perUnitInfo(p.infoUnits, tp.unit)}</small>}</> : <span className="muted">Sem preço</span>}</span>
              </button>
            );
          })}
          {!items.length && !loading && <p className="ps-empty">Nenhum produto encontrado. Confira o nome ou o código.</p>}
        </div>
        {total !== null && total > items.length && <p className="muted ps-more">Mostrando {items.length} de {total}. Digite na busca para encontrar os demais.</p>}

        <div className="ps-foot">
          <span className="muted ps-count" aria-live="polite">{n ? `${n} selecionado${n > 1 ? 's' : ''}` : 'Nenhum selecionado'}</span>
          <div className="ps-actions">
            {n > 0 && <button type="button" className="btn" onClick={() => setChosen(new Map())}>Limpar</button>}
            <button type="button" className="btn primary" disabled={!n} onClick={() => onConfirm([...chosen.values()])}>{n > 1 ? `Adicionar ${n} produtos` : n === 1 ? 'Adicionar produto' : 'Adicionar'}</button>
          </div>
        </div>
      </div>
    </Dialog>
  );
}
