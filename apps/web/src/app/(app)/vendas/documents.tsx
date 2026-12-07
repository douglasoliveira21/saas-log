'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { dateBr } from '@/lib/format';
import { Alert, useUi } from '@/components/ui';
import { boletoHtml, type BoletoPrintData } from '@/lib/boleto-print';
import { esc, printHtml, type PrintData } from './print';

export function DeliveryProofs({ orderId }: { orderId: string }) {
  const [rows, setRows] = useState<{ id: string; status: string; receiverName: string | null; deliveredAt: string | null; proofs: { id: string; kind: string }[] }[]>([]);
  const [error, setError] = useState('');
  useEffect(() => { let active = true; api<typeof rows>(`/sales/orders/${orderId}/delivery-proofs`).then(r => { if (active) setRows(r); }).catch(e => { if (active) setError(e.message); }); return () => { active = false; }; }, [orderId]);
  return <section style={{ marginTop: 12 }}><h3>Comprovantes de entrega</h3>{error && <Alert kind="error">{error}</Alert>}{!rows.length && !error && <p className="muted">Nenhum comprovante registrado nesta venda.</p>}{rows.map(r => <div className="row" key={r.id}><span>{r.status === 'DELIVERED' ? 'Entregue' : r.status === 'FAILED' ? 'Entrega não realizada' : r.status}{r.deliveredAt ? ` em ${dateBr(r.deliveredAt)}` : ''}{r.receiverName ? ` — recebido por ${r.receiverName}` : ''}</span>{r.proofs.map(p => <a className="btn sm" key={p.id} target="_blank" rel="noreferrer" href={`/api/sales/orders/${orderId}/delivery-proofs/${p.id}`}>{p.kind === 'DELIVERY' ? 'Ver canhoto/foto' : 'Ver ocorrência'}</a>)}</div>)}</section>;
}

export function BoletoActions({ orderId, titleId, available, editable, onChanged }: { orderId: string; titleId: string; available: boolean; editable: boolean; onChanged: () => void }) {
  const ui = useUi();
  const [busy, setBusy] = useState(false);
  const path = `/sales/orders/${orderId}/installments/${titleId}/boleto`;
  return <span className="row" style={{ gap: 6 }}>
    {available && <a href={`/api${path}`} className="btn sm" target="_blank" rel="noreferrer">Imprimir boleto</a>}
    {editable && <label className="btn sm" aria-disabled={busy} style={{ cursor: 'pointer' }}>{busy ? 'Anexando…' : available ? 'Trocar PDF' : 'Anexar boleto do banco'}<input hidden type="file" accept="application/pdf,.pdf" disabled={busy} onChange={async e => {
      const input = e.currentTarget; const file = input.files?.[0]; if (!file) return;
      if (file.size > 4_000_000) { ui.toast.error('O PDF deve ter no máximo 4 MB.'); input.value = ''; return; }
      setBusy(true);
      try { const data = await new Promise<string>((resolve, reject) => { const r = new FileReader(); r.onerror = () => reject(new Error('Não foi possível ler o PDF.')); r.onload = () => resolve(String(r.result).split(',')[1]); r.readAsDataURL(file); }); await api(path, 'PUT', { contentBase64: data }); ui.toast.ok('Boleto anexado à parcela.'); onChanged(); } catch (err) { ui.toast.error((err as Error).message); } finally { input.value = ''; setBusy(false); }
    }} /></label>}
    {available && editable && <button className="btn sm" onClick={async () => { if (!await ui.confirm({ title: 'Remover arquivo do boleto', message: 'Remova somente após cancelar ou alterar a cobrança no banco. Remover este arquivo não cancela o boleto bancário.', confirmLabel: 'Remover arquivo' })) return; try { await api(path, 'DELETE'); onChanged(); } catch (e) { ui.toast.error((e as Error).message); } }}>Remover PDF</button>}
  </span>;
}

/** PDF é rasterizado apenas nesta operação; o leitor e seu worker não carregam na navegação normal. */
async function pdfPages(bytes: ArrayBuffer) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdf.worker.min.mjs';
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes) });
  const doc = await task.promise;
  const pages: string[] = [];
  try {
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i); const viewport = page.getViewport({ scale: 1.7 });
      const canvas = document.createElement('canvas'); canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
      const context = canvas.getContext('2d'); if (!context) throw new Error('Não foi possível preparar o PDF.');
      await page.render({ canvasContext: context, canvas, viewport }).promise;
      pages.push(`<img class="pdf-page" src="${canvas.toDataURL('image/png')}" alt="Página do documento">`);
      page.cleanup(); canvas.width = 0; canvas.height = 0;
    }
  } finally { await task.destroy(); }
  return pages;
}

export async function printPackage(ids: string[], options: { orders: boolean; fiscal: boolean; boletos: boolean }) {
  const popup = window.open('', '_blank', 'width=1000,height=1100');
  if (!popup) throw new Error('Libere pop-ups para imprimir os documentos.');
  popup.document.write('<!doctype html><title>Preparando documentos</title><p>Preparando impressão. Aguarde…</p>');
  const parts: { html?: string; images?: string[] }[] = []; const errors: string[] = [];
  async function file(path: string) {
    const response = await fetch(`/api${path}`, { credentials: 'same-origin' });
    if (!response.ok) throw new Error(`Documento indisponível (HTTP ${response.status}).`);
    if (response.headers.get('content-type')?.includes('pdf')) parts.push({ images: await pdfPages(await response.arrayBuffer()) });
    else if (response.headers.get('content-type')?.includes('text/html')) parts.push({ html: await response.text() });
    else throw new Error('Formato do documento não suportado para impressão.');
  }
  for (const id of ids) {
    try {
      const d = await api<PrintData>(`/sales/orders/${id}/print`);
      if (options.orders) parts.push({ html: printHtml(d) });
      if (options.fiscal) {
        const docs = d.order.fiscalDocuments?.filter(n => n.status === 'AUTHORIZED') ?? [];
        if (!docs.length) errors.push(`Pedido ${d.order.number}: não há documento fiscal autorizado.`);
        for (const n of docs) try { await file(`/sales/orders/${id}/documents/${n.id}/file?kind=danfe`); } catch (e) { errors.push(`Pedido ${d.order.number}, nota: ${(e as Error).message}`); }
      }
      // boleto emitido pelo Sicoob no sistema: sai no layout com o comprovante de entrega; senão, o PDF anexado à parcela
      const sicoob = options.boletos ? await api<{ charges: { id: string; titleId: string; kind: string; status: string }[] }>(`/sales/orders/${id}/charges`).then(r => r.charges).catch(() => []) : [];
      if (options.boletos) for (const t of d.order.installments.filter(t => ['OPEN', 'PARTIAL'].includes(t.status))) {
        const charge = sicoob.find(c => c.titleId === t.id && c.kind === 'BOLETO' && c.status === 'ISSUED');
        if (charge) {
          try { const data = await api<BoletoPrintData>(`/sales/orders/${id}/charges/${charge.id}/print`); parts.push({ html: boletoHtml([data], () => `${window.location.origin}/api/sales/orders/${id}/charges/${charge.id}/qr`) }); }
          catch (e) { errors.push(`Pedido ${d.order.number}, boleto: ${(e as Error).message}`); }
          continue;
        }
        if (!t.hasBoleto) { errors.push(`Pedido ${d.order.number}, parcela ${t.installmentNo}: sem boleto emitido no Sicoob nem PDF anexado.`); continue; }
        try { await file(`/sales/orders/${id}/installments/${t.id}/boleto`); } catch (e) { errors.push(`Pedido ${d.order.number}, boleto: ${(e as Error).message}`); }
      }
    } catch (e) { errors.push(`Venda selecionada: ${(e as Error).message}`); }
  }
  if (!parts.length) { popup.close(); throw new Error(errors.join('\n') || 'Nenhum documento selecionado para impressão.'); }
  popup.document.open(); popup.document.write(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>Documentos de vendas</title><style>@page{size:A4;margin:8mm}body{margin:0;font:14px Arial}iframe{display:block;width:100%;border:0;break-before:page}iframe:first-of-type{break-before:auto}.pdf-page{display:block;width:100%;height:auto;max-height:280mm;object-fit:contain;break-before:page;break-inside:avoid}.controls{padding:16px;background:#eef2ff}@media print{.controls{display:none}}</style></head><body><div class="controls"><button id="print">Imprimir / salvar em PDF</button>${errors.length ? `<p>Documentos ausentes ou com erro:</p><ul>${errors.map(e => `<li>${esc(e)}</li>`).join('')}</ul>` : ''}</div></body></html>`); popup.document.close();
  const ready: Promise<void>[] = [];
  for (const part of parts) {
    if (part.images) for (const source of part.images) { const div = popup.document.createElement('div'); div.innerHTML = source; popup.document.body.appendChild(div); }
    else if (part.html) {
      const frame = popup.document.createElement('iframe'); frame.setAttribute('sandbox', 'allow-same-origin'); frame.title = 'Documento da venda';
      ready.push(new Promise(resolve => { frame.onload = () => { frame.style.height = `${(frame.contentDocument?.documentElement.scrollHeight ?? 1100) + 24}px`; resolve(); }; }));
      frame.srcdoc = part.html; popup.document.body.appendChild(frame);
    }
  }
  await Promise.all(ready);
  await Promise.all(Array.from(popup.document.images).map(img => img.decode().catch(() => undefined)));
  popup.document.getElementById('print')!.onclick = () => popup.print();
  popup.focus();
  return errors;
}
