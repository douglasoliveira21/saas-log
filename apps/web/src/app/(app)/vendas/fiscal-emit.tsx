'use client';

import { Check, FileCheck2, RefreshCw, TriangleAlert } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { useUi } from '@/components/ui';
import { api } from '@/lib/api';
import { brl } from '@/lib/format';

interface Issue { severity: string; code: string; message: string }
interface OutDoc { id: string; model: string; status: string; environment: string; number: number | null; series: number | null; issues?: Issue[] }
interface OrderDoc { id: string; model?: string; status: string; environment?: string; number?: number | null; splitIndex?: number | null; splitTotal?: number | null; totalInvoice?: string | null }
interface OrderLite { id: string; status: string; fiscalDocType?: string | null; fiscalDocuments?: OrderDoc[] }

const PENDING = ['DRAFT', 'PENDING_VALIDATION', 'READY_TO_TRANSMIT', 'REJECTED', 'COMMUNICATION_FAILURE', 'PENDING_CONSULT', 'TRANSMITTING'];
const NEEDS_FIX = ['DRAFT', 'PENDING_VALIDATION', 'REJECTED'];
const STATUS: Record<string, string> = { DRAFT: 'em preparação', PENDING_VALIDATION: 'com pendências', READY_TO_TRANSMIT: 'pronta para transmitir', REJECTED: 'rejeitada pela SEFAZ', COMMUNICATION_FAILURE: 'falha de comunicação', PENDING_CONSULT: 'aguardando resposta da SEFAZ', TRANSMITTING: 'transmitindo', AUTHORIZED: 'autorizada' };

/** Em qual etapa o pedido está (1 preparar · 2 conferir · 3 transmitir · 4 autorizada). Com vários cupons vale o que está MAIS atrasado. */
function stepOf(docs: { status: string }[]): number {
  if (!docs.length) return 1;
  if (docs.every((d) => d.status === 'AUTHORIZED')) return 4;
  if (docs.some((d) => NEEDS_FIX.includes(d.status))) return 2;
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
 * com confirmação do ambiente, transmite à SEFAZ. Quando a venda passa do limite do cupom (NFC-e), ela vira VÁRIOS cupons:
 * todos são conferidos e transmitidos de uma vez, e a lista mostra cada parte até a soma bater com o valor da venda.
 * Só para quem tem a permissão de emitir nota fiscal (fiscal.emit).
 */
export function EmitInvoice({ order, onDone }: { order: OrderLite; onDone: () => void }) {
  const ui = useUi();
  const [busy, setBusy] = useState('');
  const [issues, setIssues] = useState<{ blocked: number; total: number; list: Issue[]; firstId: string; sefaz?: boolean } | null>(null);
  const [env, setEnv] = useState<string | null>(null);
  if (['DRAFT', 'PENDING_APPROVAL', 'CANCELLED'].includes(order.status)) return null;
  const docs = (order.fiscalDocuments ?? []).filter((d) => d.status !== 'CANCELLED');
  const authorizedN = docs.filter((d) => d.status === 'AUTHORIZED').length;
  const multi = docs.length > 1;
  const step = issues ? 2 : stepOf(docs);
  const pending = docs.filter((d) => PENDING.includes(d.status));
  const environment = env ?? docs.find((d) => d.environment)?.environment ?? null;
  const isCupom = order.fiscalDocType === 'NFCE' || docs.some((d) => d.model === '65');
  const kind = isCupom ? (multi ? 'Cupons fiscais (NFC-e)' : 'Cupom fiscal (NFC-e)') : 'Nota fiscal (NF-e)';

  const load = (id: string) => api<OutDoc>(`/fiscal/outgoing/${id}`);

  /** Transmite todas as partes prontas (a venda pode ter vários cupons), uma por vez; a falha de uma não impede as outras. */
  async function transmit(list: OutDoc[]) {
    const ready = list.filter((d) => ['READY_TO_TRANSMIT', 'COMMUNICATION_FAILURE'].includes(d.status));
    if (!ready.length) return;
    const prod = ready.some((d) => d.environment === 'PRODUCAO');
    const many = ready.length > 1;
    const ok = await ui.confirm({
      title: `Transmitir ${many ? `${ready.length} ${ready[0].model === '65' ? 'cupons' : 'documentos'}` : ready[0].model === '65' ? 'o cupom (NFC-e)' : 'a nota (NF-e)'} à SEFAZ?`,
      message: (prod
        ? 'Ambiente de PRODUÇÃO: a nota terá valor fiscal. Depois de autorizada, só pode ser desfeita por cancelamento (em até 24 horas).'
        : 'Ambiente de HOMOLOGAÇÃO (teste): a nota NÃO terá valor fiscal. Para emitir de verdade, coloque o estabelecimento em produção no módulo Fiscal.')
        + (many ? ` A venda passou do limite de valor do cupom e foi dividida em ${list.length} partes: todas serão enviadas, uma após a outra.` : ''),
      confirmLabel: many ? `Transmitir os ${ready.length}` : 'Transmitir agora', cancelLabel: 'Agora não', danger: prod,
    });
    if (!ok) return;
    let authorized = 0; const problems: string[] = [];
    for (const [k, d] of ready.entries()) {
      const label = d.model === '65' && many ? `Cupom ${k + 1}/${ready.length}` : d.model === '65' ? 'NFC-e' : 'NF-e';
      try {
        const r = await api<{ status: string }>(`/fiscal/outgoing/${d.id}/transmit`, 'POST');
        if (r.status === 'AUTHORIZED') authorized++;
        else problems.push(`${label}: ${STATUS[r.status] ?? r.status}`);
      } catch (e) { problems.push(`${label}: ${(e as Error).message}`); }
    }
    if (!problems.length) ui.toast.ok(many ? `Os ${authorized} cupons foram autorizados pela SEFAZ.` : `${ready[0].model === '65' ? 'NFC-e' : 'NF-e'} autorizada pela SEFAZ.`);
    else {
      ui.toast.error(`${authorized} autorizado(s); ${problems.length} com problema. Veja o motivo no quadro abaixo.`);
      // mostra o motivo oficial da SEFAZ (ou do provedor) de cada documento que não passou
      const after = await Promise.all(ready.map((d) => load(d.id)));
      const reasons: Issue[] = []; const seen = new Set<string>();
      after.forEach((d, k) => {
        if (d.status === 'AUTHORIZED') return;
        const msgs = (d.issues ?? []).filter((i) => i.severity === 'BLOCKING').map((i) => i.message);
        const text = msgs.length ? msgs.join(' ') : `Situação: ${STATUS[d.status] ?? d.status}.`;
        const key = text.replace(/\d+/g, '#');
        if (!seen.has(key)) { seen.add(key); reasons.push({ severity: 'BLOCKING', code: 'SEFAZ', message: `${after.length > 1 ? `Cupom ${k + 1}/${after.length}: ` : ''}${text}` }); }
      });
      setIssues({ blocked: after.filter((d) => d.status !== 'AUTHORIZED').length, total: after.length, list: reasons, firstId: after[0]?.id ?? '', sefaz: true });
    }
  }

  async function run(fn: () => Promise<void>, key: string) {
    setBusy(key);
    try { await fn(); } catch (e) { ui.toast.error((e as Error).message); } finally { setBusy(''); onDone(); }
  }

  /** Confere todas as partes (e revalida as que estavam com pendência); se tudo certo, transmite todas as prontas. */
  async function work(ids: string[], revalidateFirst: boolean) {
    if (revalidateFirst) {
      for (const id of ids) {
        const d = await load(id);
        if (NEEDS_FIX.includes(d.status)) await api(`/fiscal/outgoing/${id}/revalidate`, 'POST').catch(() => undefined);
      }
    }
    const list = await Promise.all(ids.map(load));
    setEnv(list[0]?.environment ?? null);
    const blocked = list.filter((d) => NEEDS_FIX.includes(d.status));
    if (blocked.length) {
      const seen = new Set<string>(); const all: Issue[] = [];
      for (const d of blocked) for (const i of d.issues ?? []) if (i.severity === 'BLOCKING' && !seen.has(i.message)) { seen.add(i.message); all.push(i); }
      setIssues({ blocked: blocked.length, total: list.length, list: all, firstId: blocked[0].id });
      return;
    }
    setIssues(null);
    await transmit(list);
  }

  const emit = () => run(async () => {
    const model = order.fiscalDocType === 'NFCE' ? '65' : order.fiscalDocType === 'NFE' ? '55' : undefined;
    const r = await api<{ ids: string[]; existing?: boolean }>('/fiscal/outgoing/prepare', 'POST', { salesOrderId: order.id, ...(model ? { model } : {}) });
    await work(r.ids, !!r.existing);
  }, 'emit');

  const recheck = () => run(async () => { await work(docs.filter((d) => d.status !== 'AUTHORIZED').map((d) => d.id), true); }, 'reval');

  const consult = () => run(async () => {
    let ok = 0;
    for (const d of pending.filter((x) => x.status === 'PENDING_CONSULT' || x.status === 'TRANSMITTING')) {
      const r = await api<{ status: string }>(`/fiscal/outgoing/${d.id}/consult`, 'POST');
      if (r.status === 'AUTHORIZED') ok++;
    }
    ui.toast.ok(ok ? `${ok} autorizada(s) pela SEFAZ.` : 'A SEFAZ ainda não concluiu. Tente de novo em instantes.');
  }, 'consult');

  const waitingConsult = pending.some((d) => d.status === 'PENDING_CONSULT' || d.status === 'TRANSMITTING');
  const done = step === 4;
  const sum = docs.reduce((s, d) => s + (d.totalInvoice ? Number(d.totalInvoice) : 0), 0);

  return (
    <section className="fx" aria-label="Emissão da nota fiscal">
      <header className="fx-head">
        <div className="fx-title">
          <FileCheck2 aria-hidden />
          <div>
            <strong>{kind}</strong>
            <span className="muted">
              {done ? (multi ? `Os ${docs.length} cupons foram autorizados pela SEFAZ.` : 'Emitida e autorizada pela SEFAZ.')
                : multi ? `${authorizedN} de ${docs.length} cupons autorizados — faltam ${docs.length - authorizedN}.`
                  : pending.length ? `Situação: ${STATUS[pending[0].status] ?? pending[0].status}.` : 'Ainda não emitida para este pedido.'}
            </span>
          </div>
        </div>
        <div className="fx-meta">
          {environment && <span className={`badge ${environment === 'PRODUCAO' ? 'ok' : 'warn'}`} title="Ambiente do estabelecimento no módulo Fiscal">{environment === 'PRODUCAO' ? 'Produção · com valor fiscal' : 'Homologação · teste, sem valor fiscal'}</span>}
          {!done && (waitingConsult
            ? <button className="btn sm" disabled={!!busy} onClick={consult}><RefreshCw aria-hidden />{busy === 'consult' ? 'Consultando…' : 'Consultar SEFAZ'}</button>
            : <button className="btn primary" disabled={!!busy} onClick={emit}><FileCheck2 aria-hidden />{busy === 'emit' ? 'Preparando…' : pending.length ? (multi ? `Continuar emissão (${docs.length - authorizedN} faltando)` : 'Continuar emissão') : 'Emitir nota fiscal'}</button>)}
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

      {multi && (
        <div className="fx-parts" aria-label="Cupons desta venda">
          <p className="muted" style={{ margin: '0 0 6px', fontSize: '0.84rem' }}>A venda passou do limite de valor de cada cupom e foi dividida. A soma dos cupons é o valor da venda{sum > 0 ? <>: <strong>{brl(sum)}</strong></> : null}.</p>
          <ul className="fx-parts-list">
            {docs.map((d, i) => (
              <li key={d.id}>
                <span>Cupom {d.splitIndex ?? i + 1}/{d.splitTotal ?? docs.length}{d.number ? ` · nº ${d.number}` : ''}</span>
                <span className="fx-part-val">{d.totalInvoice ? brl(d.totalInvoice) : ''}</span>
                <span className={`badge ${d.status === 'AUTHORIZED' ? 'ok' : NEEDS_FIX.includes(d.status) ? 'warn' : ''}`}>{d.status === 'AUTHORIZED' ? 'Autorizado' : (STATUS[d.status] ?? d.status)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {!issues && step === 2 && <p className="muted" style={{ margin: 0, fontSize: '0.84rem' }}>Há dados a corrigir antes de transmitir. Toque em <strong>Continuar emissão</strong> para ver a lista.</p>}
      {issues && (
        <div className="alert warn fx-issues" role="status">
          <TriangleAlert aria-hidden />
          <div>
            <strong>{issues.sefaz ? 'A SEFAZ não autorizou. Motivo informado:' : `Falta pouco: corrija ${issues.list.length > 1 ? `estes ${issues.list.length} pontos` : 'este ponto'} e confira de novo.`}</strong>
            {issues.total > 1 && <div className="muted" style={{ fontSize: '0.84rem' }}>{issues.blocked} de {issues.total} cupons {issues.sefaz ? 'não foram autorizados' : 'estão com pendência (em geral é a mesma correção para todos)'}.</div>}
            <ul>{(issues.list.length ? issues.list : [{ code: 'x', severity: 'BLOCKING', message: 'Há pendências no documento.' }]).map((i, n) => <li key={n}>{i.message}</li>)}</ul>
            <div className="fx-actions">
              <button className="btn sm primary" disabled={!!busy} onClick={recheck}><RefreshCw aria-hidden />{busy === 'reval' ? 'Conferindo…' : issues.total > 1 ? 'Já corrigi — conferir todos de novo' : 'Já corrigi — conferir de novo'}</button>
              <Link className="btn sm" href="/fiscal">Abrir no módulo Fiscal</Link>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
