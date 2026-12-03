'use client';

import { ImageUp } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Dialog } from '@/components/ui';
import { api } from '@/lib/api';

interface Prod { id: string; sku: string; name: string; barcode: string | null; _count: { images: number } }
interface Row { file: File; url: string; product: Prod | null; status: 'wait' | 'sent' | 'error'; error?: string }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Códigos que o nome do arquivo pode representar: "100_102.png" → "100_102" e "100". */
export function codesFromFileName(name: string): string[] {
  const base = name.replace(/\.[^.]+$/, '').trim();
  const m = /^(.+?)[_ ]\(?\d+\)?$/.exec(base);
  return m ? [base, m[1].trim()] : [base];
}

/** Casa o arquivo com o produto por SKU (também no formato ALKORD-código) ou código de barras. */
export function matchPhoto(name: string, products: Prod[]): Prod | null {
  for (const code of codesFromFileName(name)) {
    const c = code.toUpperCase();
    const hit = products.find((p) => p.sku.toUpperCase() === `ALKORD-${c}`) ?? products.find((p) => p.sku.toUpperCase() === c) ??products.find((p) => p.barcode === code);
    if (hit) return hit;
  }
  return null;
}

const toBase64 = (file: File) => new Promise<string>((resolve, reject) => {
  const r = new FileReader();
  r.onerror = () => reject(new Error('Não foi possível ler o arquivo.'));
  r.onload = () => resolve(String(r.result).split(',')[1] ?? '');
  r.readAsDataURL(file);
});

/** Envia uma foto sem os avisos por requisição (seriam centenas) e espera se o limite de requisições for atingido. */
async function upload(productId: string, file: File) {
  const contentBase64 = await toBase64(file);
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`/api/products/${productId}/images`, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-dh-csrf': '1' }, body: JSON.stringify({ contentType: file.type, contentBase64 }) });
    if (res.ok) return;
    if (res.status === 429 && attempt < 5) { await sleep(15_000); continue; }
    if (res.status === 401 && attempt === 0) { await api('/auth/me'); continue; } // renova a sessão
    const body = (await res.json().catch(() => null)) as { message?: string | string[] } | null;
    throw new Error(Array.isArray(body?.message) ? body.message.join(' ') : body?.message ?? `Erro ${res.status}`);
  }
}

/** Importar fotos em lote: o nome de cada arquivo é o código (SKU) ou o código de barras do produto. */
export function BulkPhotos({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [products, setProducts] = useState<Prod[] | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [replaceToo, setReplaceToo] = useState(false);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState('');
  const stop = useRef(false);

  useEffect(() => {
    (async () => {
      const all: Prod[] = [];
      for (;;) {
        const r = await api<{ items: Prod[]; total: number }>(`/products?limit=200&offset=${all.length}`);
        all.push(...r.items);
        if (!r.items.length || all.length >= r.total) break;
      }
      setProducts(all);
    })().catch((e) => setError((e as Error).message));
    return () => { stop.current = true; };
  }, []);
  useEffect(() => () => rows.forEach((r) => URL.revokeObjectURL(r.url)), [rows.length]); // eslint-disable-line react-hooks/exhaustive-deps

  function choose(files: FileList | null) {
    if (!files || !products) return;
    const list = [...files].filter((f) => ['image/jpeg', 'image/png', 'image/webp'].includes(f.type));
    setRows(list.map((file) => ({ file, url: URL.createObjectURL(file), product: matchPhoto(file.name, products), status: 'wait' as const })));
    setProgress(0);
  }

  const toSend = useMemo(() => rows.filter((r) => r.product && r.status !== 'sent' && (replaceToo || !r.product._count.images)), [rows, replaceToo]);
  const unmatched = rows.filter((r) => !r.product).length;
  const already = rows.filter((r) => r.product && r.product._count.images > 0).length;
  const sent = rows.filter((r) => r.status === 'sent').length;
  const failed = rows.filter((r) => r.status === 'error').length;

  async function start() {
    setBusy(true); stop.current = false; setProgress(0);
    const queue = [...toSend];
    for (let i = 0; i < queue.length && !stop.current; i++) {
      const row = queue[i];
      try { await upload(row.product!.id, row.file); setRows((cur) => cur.map((r) => (r.file === row.file ? { ...r, status: 'sent' } : r))); }
      catch (e) { setRows((cur) => cur.map((r) => (r.file === row.file ? { ...r, status: 'error', error: (e as Error).message } : r))); }
      setProgress(i + 1);
    }
    setBusy(false); onDone();
  }

  return (
    <Dialog title="Importar fotos em lote" description="O nome de cada arquivo deve ser o código (SKU) ou o código de barras do produto, por exemplo 112.jpg ou 112_145.jpg. Confira a lista antes de enviar." onClose={() => { stop.current = true; onClose(); }} wide>
      <div style={{ padding: '4px 20px 18px', display: 'grid', gap: 12 }}>
        {error && <Alert kind="error">{error}</Alert>}
        {!products ? <p className="muted">Carregando os produtos…</p> : (
          <input type="file" multiple accept="image/jpeg,image/png,image/webp" aria-label="Escolher as fotos" disabled={busy} onChange={(e) => choose(e.target.files)} />
        )}
        {rows.length > 0 && (
          <>
            <p role="status" style={{ margin: 0 }}>
              <strong>{rows.length}</strong> foto(s): <strong>{rows.length - unmatched}</strong> com produto, {unmatched} sem produto, {already} de produto que já tem foto{sent ? `, ${sent} enviada(s)` : ''}{failed ? `, ${failed} com erro` : ''}.
            </p>
            {already > 0 && <label className="row" style={{ gap: 8 }}><input type="checkbox" checked={replaceToo} disabled={busy} onChange={(e) => setReplaceToo(e.target.checked)} style={{ width: 'auto' }} /> Acrescentar a foto também em produtos que já têm</label>}
            <div style={{ maxHeight: '45vh', overflow: 'auto', display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 6 }}>
              {rows.map((r) => (
                <div key={r.file.name} className="row" style={{ gap: 10, flexWrap: 'nowrap', alignItems: 'center' }}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={r.url} alt="" width={44} height={44} loading="lazy" style={{ objectFit: 'contain', background: '#fff', borderRadius: 6, flex: 'none' }} />
                  <span style={{ minWidth: 0, flex: 1, fontSize: '0.86rem' }}>
                    <strong style={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.product ? `${r.product.sku} — ${r.product.name}` : 'Nenhum produto com este código'}</strong>
                    <span className="muted">{r.file.name}{r.error ? ` · ${r.error}` : ''}</span>
                  </span>
                  <span className={`badge ${r.status === 'sent' ? 'ok' : r.status === 'error' || !r.product ? 'warn' : ''}`}>{r.status === 'sent' ? 'Enviada' : r.status === 'error' ? 'Erro' : !r.product ? 'Ignorada' : r.product._count.images && !replaceToo ? 'Já tem foto' : 'Pronta'}</span>
                </div>
              ))}
            </div>
            <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
              {busy && <><span className="muted" aria-live="polite">Enviando {progress} de {progress + toSend.length}…</span><button type="button" className="btn" onClick={() => { stop.current = true; }}>Parar</button></>}
              <button type="button" className="btn primary" disabled={busy || !toSend.length} onClick={start}><ImageUp aria-hidden />Enviar {toSend.length} foto(s)</button>
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}
