'use client';

import { Check, FileCheck2, RefreshCw, TriangleAlert } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { useUi } from '@/components/ui';
import { api } from '@/lib/api';

interface Issue { severity: string; code: string; message: string }
interface OutDoc { id: string; model: string; status: string; environment: string; number: number | null; series: number | null; issues?: Issue[] }
interface OrderLite { id: string; status: string; fiscalDocType?: string | null; fiscalDocuments?: { id: string; status: string; environment?: string }[] }

const PENDING = ['DRAFT', 'PENDING_VALIDATION', 'READY_TO_TRANSMIT', 'REJECTED', 'COMMUNICATION_FAILURE', 'PENDING_CONSULT', 'TRANSMITTING'];
const STATUS: Record<string, string> = { DRAFT: 'em preparação', PENDING_VALIDATION: 'com pendências', READY_TO_TRANSMIT: 'pronta para transmitir', REJECTED: 'rejeitada pela SEFAZ', COMMUNICATION_FAILURE: 'falha de comunicação', PENDING_CONSULT: 'aguardando resposta da SEFAZ', TRANSMITTING: 'transmitindo', AUTHORIZED: 'autorizada' };

/** Em qual etapa o pedido está (1 preparar · 2 conferir · 3 transmitir · 4 autorizada). */
function stepOf(docs: { status: string }[]): number {
  if (!docs.length) return 1;
  if (docs.every((d) => d.status === 'AUTHORIZED')) return 4;
  if (docs.some((d) => ['PENDING_VALIDATION', 'REJECTED', 'DRAFT'].includes(d.status))) return 2;
  return 3;
}
const STEPS = [
  { n: 1, title: 'Preparar', hint: 'O sistema monta a nota com os itens, o cliente e os impostos.' },
  { n: 2, title: 'Conferir', hint: 'Se faltar algum dado (NCM, endereço, regra fiscal), aparece aqui o que corrigir.' },
  { n: 3, title: 'Transmitir', hint: 'A nota vai para a SEFAZ. Você confirma o ambiente antes.' },
  { n: 4, title: 'Autorizada', hint: 'DANFE e XML ficam disponíveis logo abaixo, e o cliente pode receber por e-mail.' },
];

/**
 * "Emitir nota fiscal" no próprio pedido, em etapas: prepara (com o tipo escolhido na venda), mostra as pendências se houver e,
 * com confirmação do ambiente, transmite à SEFAZ. Só para quem tem a permissão de emitir nota (fiscal.emit).
 */
export function EmitInvoice({ order, onDone }: { order: OrderLite; onDone: () => void }) {
  const ui = useUi();
  const [busy, setBusy] = useState('');
  const [issues, setIssues] = useState<{ doc: OutDoc; list: Issue[] } | null>(null);
  const [env, setEnv] = useState<string | null>(null);
  if (['DRAFT', 'PENDING_APPROVAL', 'CANCELLED'].includes(order.status)) return null;
  const docs = (order.fiscalDocuments ?? []).filter((d) => d.status !== 'CANCELLED');
  const step = issues ? 2 : stepOf(docs);
  const pending = docs.filter((d) => PENDING.includes(d.status));
  const environment = env ?? docs.find((d) => d.environment)?.environment ?? null;
  const kind = order.fiscalDocType === 'NFCE' ? 'Cupom fiscal (NFC-e)' : 'Nota fiscal (NF-e)';

  const load = (id: string) => api<OutDoc>(`/fiscal/outgoing/${id}`);

  /** Transmite as partes prontas (NFC-e pode ser dividida em mais de um cupom pelo limite de valor). */
  async function transmit(list: OutDoc[]) {
    const ready = list.filter((d) => ['READY_TO_TRANSMIT', 'COMMUNICATION_FAILURE'].includes(d.status));
    if (!ready.length) return;
    const prod = ready.some((d) => d.environment === 'PRODUCAO');
    const ok = await ui.confirm({
      title: `Transmitir ${ready.length > 1 ? `${ready.length} documentos` : ready[0].model === '65' ? 'o cupom (NFC-e)' : 'a nota (NF-e)'} à SEFAZ?`,
      message: prod
        ? 'Ambiente de PRODUÇÃO: a nota terá valor fiscal. Depois de autorizada, só pode ser desfeita por cancelamento (em até 24 horas).'
        : 'Ambiente de HOMOLOGAÇÃO (teste): a nota NÃO terá valor fiscal. Para emitir de verdade, coloque o estabelecimento em produção no módulo Fiscal.',
      confirmLabel: 'Transmitir agora', cancelLabel: 'Agora não', danger: prod,
    });
    if (!ok) return;
    for (const d of ready) {
      const r = await api<{ status: string }>(`/fiscal/outgoing/${d.id}/transmit`, 'POST');
      if (r.status === 'AUTHORIZED') ui.toast.ok(`${d.model === '65' ? 'NFC-e' : 'NF-e'} autorizada pela SEFAZ.`);
      else if (r.status === 'PENDING_CONSULT') ui.toast.info('A SEFAZ não respondeu a tempo. Toque em "Consultar SEFAZ" em instantes — a nota não será enviada de novo.');
      else ui.toast.error(`Resultado: ${STATUS[r.status] ?? r.status}. Veja os detalhes no módulo Fiscal.`);
    }
  }

  async function run(fn: () => Promise<void>, key: string) {
    setBusy(key);
    try { await fn(); } catch (e) { ui.toast.error((e as Error).message); } finally { setBusy(''); onDone(); }
  }

  const emit = () => run(async () => {
    const model = order.fiscalDocType === 'NFCE' ? '65' : order.fiscalDocType === 'NFE' ? '55' : undefined;
    const r = await api<{ ids: string[] }>('/fiscal/outgoing/prepare', 'POST', { salesOrderId: order.id, ...(model ? { model } : {}) });
    const list = await Promise.all(r.ids.map(load));
    setEnv(list[0]?.environment ?? null);
    const blocked = list.find((d) => ['PENDING_VALIDATION', 'REJECTED', 'DRAFT'].includes(d.status));
    if (blocked) { setIssues({ doc: blocked, list: (blocked.issues ?? []).filter((i) => i.severity === 'BLOCKING') }); return; }
    setIssues(null);
    await transmit(list);
  }, 'emit');

  const revalidate = (id: string) => run(async () => {
    const r = await api<{ status: string; issues: Issue[] }>(`/fiscal/outgoing/${id}/revalidate`, 'POST');
    const d = await load(id);
    if (r.status === 'READY_TO_TRANSMIT') { setIssues(null); await transmit([d]); }
    else setIssues({ doc: d, list: (r.issues ?? []).filter((i) => i.severity === 'BLOCKING') });
  }, 'reval');

  const consult = (id: string) => run(async () => {
    const r = await api<{ status: string }>(`/fiscal/outgoing/${id}/consult`, 'POST');
    if (r.status === 'AUTHORIZED') ui.toast.ok('Nota autorizada pela SEFAZ.'); else ui.toast.info(`Situação: ${STATUS[r.status] ?? r.status}.`);
  }, 'consult');

  const waitingConsult = pending.find((d) => d.status === 'PENDING_CONSULT' || d.status === 'TRANSMITTING');
  const done = step === 4;

  return (
    <section className="fx" aria-label="Emissão da nota fiscal">
      <header className="fx-head">
        <div className="fx-title">
          <FileCheck2 aria-hidden />
          <div>
            <strong>{kind}</strong>
            <span className="muted">{done ? 'Emitida e autorizada pela SEFAZ.' : pending.length ? `Situação: ${STATUS[pending[0].status] ?? pending[0].status}.` : 'Ainda não emitida para este pedido.'}</span>
          </div>
        </div>
        <div className="fx-meta">
          {environment && <span className={`badge ${environment === 'PRODUCAO' ? 'ok' : 'warn'}`} title="Ambiente do estabelecimento no módulo Fiscal">{environment === 'PRODUCAO' ? 'Produção · com valor fiscal' : 'Homologação · teste, sem valor fiscal'}</span>}
          {!done && (waitingConsult
            ? <button className="btn sm" disabled={!!busy} onClick={() => consult(waitingConsult.id)}><RefreshCw aria-hidden />{busy === 'consult' ? 'Consultando…' : 'Consultar SEFAZ'}</button>
            : <button className="btn primary" disabled={!!busy} onClick={emit}><FileCheck2 aria-hidden />{busy === 'emit' ? 'Preparando…' : pending.length ? 'Continuar emissão' : 'Emitir nota fiscal'}</button>)}
        </div>
      </header>

      <ol className="fx-steps" aria-label="Etapas da emissão">
        {STEPS.map((s) => {
          const state = s.n < step || done ? 'done' : s.n === step ? 'current' : 'todo';
          return (
            <li key={s.n} className={`fx-step ${state}`} aria-current={state === 'current' ? 'step' : undefined}>
              <span className="fx-dot" aria-hidden>{state === 'done' ? <Check size={14} /> : s.n}</span>
              <span className="fx-txt"><strong>{s.title}</strong><small>{s.hint}</small></span>
            </li>
          );
        })}
      </ol>

      {!issues && step === 2 && <p className="muted" style={{ margin: 0, fontSize: '0.84rem' }}>Há dados a corrigir antes de transmitir. Toque em <strong>Continuar emissão</strong> para ver a lista.</p>}
      {issues && (
        <div className="alert warn fx-issues" role="status">
          <TriangleAlert aria-hidden />
          <div>
            <strong>Falta pouco: corrija {issues.list.length > 1 ? `estes ${issues.list.length} pontos` : 'este ponto'} e confira de novo.</strong>
            <ul>{(issues.list.length ? issues.list : [{ code: 'x', severity: 'BLOCKING', message: 'Há pendências no documento.' }]).map((i, n) => <li key={n}>{i.message}</li>)}</ul>
            <div className="fx-actions">
              <button className="btn sm primary" disabled={!!busy} onClick={() => revalidate(issues.doc.id)}><RefreshCw aria-hidden />{busy === 'reval' ? 'Conferindo…' : 'Já corrigi — conferir de novo'}</button>
              <Link className="btn sm" href="/fiscal">Abrir no módulo Fiscal</Link>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
