import { request as httpsRequest, Agent } from 'node:https';
import { request as httpRequest } from 'node:http';
import { createSecureContext } from 'node:tls';
import { pfxToPem } from '../fiscal/sefaz/pfx';

/**
 * Cliente das APIs do Sicoob (Cobrança Bancária v3 e Pix Recebimentos v2).
 * Autenticação: client_credentials com o client_id do aplicativo e TLS mútuo com o certificado A1 (ICP-Brasil) da empresa.
 * Nas chamadas: `Authorization: Bearer <token>` e `client_id: <client_id>`.
 * Endereços configuráveis por ambiente (SICOOB_AUTH_URL, SICOOB_BOLETO_URL, SICOOB_PIX_URL) — os testes apontam para um servidor falso.
 */
export interface SicoobCreds { clientId: string; pfx: Buffer; passphrase: string; environment: 'SANDBOX' | 'PRODUCTION' }

export const BOLETO_SCOPES = 'boletos_consulta boletos_inclusao boletos_alteracao webhooks_inclusao webhooks_consulta webhooks_alteracao';
export const PIX_SCOPES = 'cob.read cob.write pix.read pix.write webhook.read webhook.write';

const URLS = {
  auth: () => process.env.SICOOB_AUTH_URL ?? 'https://auth.sicoob.com.br/auth/realms/cooperado/protocol/openid-connect/token',
  boleto: () => (process.env.SICOOB_BOLETO_URL ?? 'https://api.sicoob.com.br/cobranca-bancaria/v3').replace(/\/$/, ''),
  pix: () => (process.env.SICOOB_PIX_URL ?? 'https://api.sicoob.com.br/pix/api/v2').replace(/\/$/, ''),
};

export class SicoobError extends Error {
  constructor(message: string, public readonly status: number, public readonly retryable: boolean) { super(message); }
}

interface RawResponse { status: number; body: string; headers: Record<string, string | string[] | undefined> }

/** Requisição com TLS mútuo (https) ou simples (http, só em testes). Timeout fixo: nunca prende a tela. */
function call(url: string, opts: { method: string; headers: Record<string, string>; body?: string; creds: SicoobCreds; timeoutMs?: number }): Promise<RawResponse> {
  const u = new URL(url);
  const isHttps = u.protocol === 'https:';
  return new Promise((resolve, reject) => {
    const req = (isHttps ? httpsRequest : httpRequest)(u, {
      method: opts.method,
      headers: { accept: 'application/json', ...opts.headers, ...(opts.body !== undefined ? { 'content-length': String(Buffer.byteLength(opts.body)) } : {}) },
      ...(isHttps ? { agent: agentFor(opts.creds) } : {}),
      timeout: opts.timeoutMs ?? 25_000,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers }));
    });
    req.on('timeout', () => req.destroy(new Error('tempo esgotado na comunicação com o Sicoob')));
    req.on('error', (e) => reject(new SicoobError(`Falha de comunicação com o Sicoob: ${e.message}`, 0, true)));
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

// um agente (conexão TLS) por certificado
const agents = new Map<string, Agent>();
function agentFor(c: SicoobCreds): Agent {
  const key = `${c.clientId}:${c.pfx.length}:${c.pfx.subarray(0, 64).toString('base64')}`;
  let a = agents.get(key);
  if (!a) {
    a = new Agent({ ...tlsCredentials(c), keepAlive: true, maxSockets: 4 });
    agents.set(key, a);
  }
  return a;
}

/**
 * Certificado para o TLS mútuo. O OpenSSL 3 (Node atual) não lê PFX com criptografia antiga (RC2/3DES), formato ainda
 * comum em certificados A1 brasileiros ("Unsupported PKCS12 PFX data"). Tenta o PFX direto; se não der, converte para PEM.
 */
export function tlsCredentials(c: Pick<SicoobCreds, 'pfx' | 'passphrase'>, nativeCheck: (o: { pfx: Buffer; passphrase: string }) => unknown = createSecureContext): { pfx: Buffer; passphrase: string } | { key: string; cert: string } {
  try { nativeCheck({ pfx: c.pfx, passphrase: c.passphrase }); return { pfx: c.pfx, passphrase: c.passphrase }; } catch { /* formato antigo: converte abaixo */ }
  try {
    const pem = pfxToPem(c.pfx, c.passphrase);
    const cert = [pem.certPem, ...pem.chainPem].join('\n');
    createSecureContext({ key: pem.keyPem, cert });
    return { key: pem.keyPem, cert };
  } catch (e) {
    const msg = (e as Error).message ?? '';
    throw new SicoobError(/password|mac|decrypt|Invalid/i.test(msg) ? 'Senha do certificado digital incorreta.' : `Não foi possível ler o certificado digital (.pfx): ${msg}`, 0, false);
  }
}

// token por (aplicativo, escopos), renovado 60 s antes de vencer
const tokens = new Map<string, { token: string; until: number }>();
export function clearSicoobTokens() { tokens.clear(); }

async function token(c: SicoobCreds, scope: string): Promise<string> {
  const key = `${c.clientId}|${scope}`;
  const hit = tokens.get(key);
  if (hit && hit.until > Date.now()) return hit.token;
  const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: c.clientId, scope }).toString();
  const r = await call(URLS.auth(), { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body, creds: c });
  const j = parse(r.body) as { access_token?: string; expires_in?: number; error_description?: string; error?: string } | null;
  if (r.status !== 200 || !j?.access_token) {
    throw new SicoobError(`O Sicoob recusou a autenticação (${r.status}): ${j?.error_description ?? j?.error ?? (r.body.slice(0, 200) || 'sem detalhes')}. Confira o Client ID, o certificado cadastrado no aplicativo do Sicoob e os escopos liberados.`, r.status, r.status >= 500);
  }
  tokens.set(key, { token: j.access_token, until: Date.now() + Math.max(60, (j.expires_in ?? 300) - 60) * 1000 });
  return j.access_token;
}

const parse = (s: string): unknown => { try { return s ? JSON.parse(s) : null; } catch { return null; } };

/** Mensagem de erro legível a partir das respostas do Sicoob (cobrança: `mensagens[]`; Pix: problem+json com `violacoes[]`). */
export function sicoobMessage(status: number, body: string): string {
  const j = parse(body) as { mensagens?: { mensagem: string; codigo?: string }[]; detail?: string; title?: string; violacoes?: { razao: string; propriedade?: string }[]; message?: string } | null;
  const parts = [
    ...(j?.mensagens ?? []).map((m) => m.mensagem),
    ...(j?.violacoes ?? []).map((v) => `${v.razao}${v.propriedade ? ` (${v.propriedade})` : ''}`),
    j?.detail, j?.message, j?.title,
  ].filter(Boolean) as string[];
  return `Sicoob respondeu ${status}: ${parts.length ? [...new Set(parts)].join(' • ') : body.slice(0, 200) || 'sem detalhes'}`;
}

async function api<T>(c: SicoobCreds, base: 'boleto' | 'pix', method: string, path: string, body?: unknown): Promise<{ status: number; data: T | null }> {
  const t = await token(c, base === 'boleto' ? BOLETO_SCOPES : PIX_SCOPES);
  const r = await call(`${URLS[base]()}${path}`, {
    method, creds: c, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { authorization: `Bearer ${t}`, client_id: c.clientId, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
  });
  if (r.status === 401) tokens.delete(`${c.clientId}|${base === 'boleto' ? BOLETO_SCOPES : PIX_SCOPES}`);
  if (r.status >= 400) throw new SicoobError(sicoobMessage(r.status, r.body), r.status, r.status >= 500 || r.status === 429);
  return { status: r.status, data: parse(r.body) as T | null };
}

// ───────────── Cobrança Bancária v3 ─────────────

export interface BoletoInput {
  numeroCliente: number; numeroContaCorrente: number; seuNumero: string; identificacaoBoletoEmpresa: string;
  valor: number; dataEmissao: string; dataVencimento: string; numeroParcela: number;
  multaPct: number; jurosMesPct: number; comPix: boolean; mensagens: string[];
  pagador: { numeroCpfCnpj: string; nome: string; endereco: string; bairro: string; cidade: string; cep: string; uf: string; email?: string };
}
export interface BoletoResult { nossoNumero: string; linhaDigitavel: string; codigoBarras: string; pdfBoleto?: string; qrCode?: string; situacaoBoleto?: string }

const addDays = (ymd: string, n: number) => new Date(new Date(`${ymd}T00:00:00Z`).getTime() + n * 86_400_000).toISOString().slice(0, 10);
const cut = (s: string, n: number) => s.normalize('NFC').trim().slice(0, n);

/** Corpo do POST /boletos (modalidade 1 — simples com registro). Multa e juros começam no dia seguinte ao vencimento. */
export function boletoBody(b: BoletoInput) {
  const after = addDays(b.dataVencimento, 1);
  return {
    numeroCliente: b.numeroCliente, codigoModalidade: 1, numeroContaCorrente: b.numeroContaCorrente, codigoEspecieDocumento: 'DM',
    dataEmissao: b.dataEmissao, seuNumero: cut(b.seuNumero, 18), identificacaoBoletoEmpresa: cut(b.identificacaoBoletoEmpresa, 25),
    identificacaoEmissaoBoleto: 1, identificacaoDistribuicaoBoleto: 2, valor: Math.round(b.valor * 100) / 100, dataVencimento: b.dataVencimento,
    tipoDesconto: 0,
    ...(b.multaPct > 0 ? { tipoMulta: 2, dataMulta: after, valorMulta: b.multaPct } : { tipoMulta: 0 }),
    ...(b.jurosMesPct > 0 ? { tipoJurosMora: 2, dataJurosMora: after, valorJurosMora: b.jurosMesPct } : { tipoJurosMora: 3 }),
    numeroParcela: Math.min(Math.max(b.numeroParcela, 1), 99), aceite: true, codigoNegativacao: 3, codigoProtesto: 3,
    pagador: {
      numeroCpfCnpj: b.pagador.numeroCpfCnpj, nome: cut(b.pagador.nome, 50), endereco: cut(b.pagador.endereco, 40), bairro: cut(b.pagador.bairro, 30),
      cidade: cut(b.pagador.cidade, 40), cep: b.pagador.cep, uf: b.pagador.uf, ...(b.pagador.email ? { email: b.pagador.email } : {}),
    },
    mensagensInstrucao: b.mensagens.slice(0, 5).map((m) => cut(m, 40)),
    gerarPdf: true, codigoCadastrarPIX: b.comPix ? 1 : 2,
  };
}

export const sicoob = {
  async createBoleto(c: SicoobCreds, b: BoletoInput): Promise<BoletoResult> {
    const r = await api<{ resultado: BoletoResult & { nossoNumero: number | string } }>(c, 'boleto', 'POST', '/boletos', boletoBody(b));
    const x = r.data?.resultado;
    if (!x?.nossoNumero || !x.linhaDigitavel) throw new SicoobError('O Sicoob não devolveu o nosso número / linha digitável do boleto.', r.status, false);
    return { ...x, nossoNumero: String(x.nossoNumero) };
  },
  async getBoleto(c: SicoobCreds, numeroCliente: number, nossoNumero: string): Promise<(BoletoResult & { situacaoBoleto?: string; listaHistorico?: { dataHistorico: string; tipoHistorico: string; descricaoHistorico: string }[] }) | null> {
    const r = await api<{ resultado: BoletoResult }>(c, 'boleto', 'GET', `/boletos?numeroCliente=${numeroCliente}&codigoModalidade=1&nossoNumero=${encodeURIComponent(nossoNumero)}`);
    return r.status === 204 ? null : (r.data?.resultado ?? null);
  },
  async boletoPdf(c: SicoobCreds, numeroCliente: number, nossoNumero: string): Promise<Buffer | null> {
    const r = await api<{ resultado: { pdfBoleto?: string } }>(c, 'boleto', 'GET', `/boletos/segunda-via?numeroCliente=${numeroCliente}&codigoModalidade=1&nossoNumero=${encodeURIComponent(nossoNumero)}&gerarPdf=true`);
    const b64 = r.data?.resultado?.pdfBoleto;
    return b64 ? Buffer.from(b64, 'base64') : null;
  },
  async cancelBoleto(c: SicoobCreds, numeroCliente: number, nossoNumero: string): Promise<void> {
    await api(c, 'boleto', 'POST', `/boletos/${encodeURIComponent(nossoNumero)}/baixar`, { numeroCliente, codigoModalidade: 1 });
  },
  async registerBoletoWebhook(c: SicoobCreds, url: string, email?: string): Promise<string> {
    const r = await api<{ resultado: { idWebhook: number } }>(c, 'boleto', 'POST', '/webhooks', { url, codigoTipoMovimento: 7, codigoPeriodoMovimento: 1, ...(email ? { email } : {}) });
    return String(r.data?.resultado?.idWebhook ?? '');
  },

  // ───────────── Pix Recebimentos v2 (padrão Bacen) ─────────────
  async createPix(c: SicoobCreds, p: { chave: string; valor: number; expiracaoSeg: number; devedor?: { cpf?: string; cnpj?: string; nome: string }; solicitacao: string; infos?: { nome: string; valor: string }[] }) {
    const body = {
      calendario: { expiracao: p.expiracaoSeg }, ...(p.devedor ? { devedor: p.devedor } : {}),
      valor: { original: p.valor.toFixed(2) }, chave: p.chave, solicitacaoPagador: cut(p.solicitacao, 140), ...(p.infos?.length ? { infoAdicionais: p.infos } : {}),
    };
    const r = await api<{ txid: string; status: string; brcode?: string; pixCopiaECola?: string; loc?: { brcode?: string } }>(c, 'pix', 'POST', '/cob', body);
    const d = r.data;
    const code = d?.brcode ?? d?.pixCopiaECola ?? d?.loc?.brcode;
    if (!d?.txid || !code) throw new SicoobError('O Sicoob não devolveu o txid / código Pix copia e cola.', r.status, false);
    return { txid: d.txid, status: d.status, copiaECola: code };
  },
  async getPix(c: SicoobCreds, txid: string) {
    const r = await api<{ status: string; pix?: { endToEndId: string; valor: string; horario: string }[] }>(c, 'pix', 'GET', `/cob/${encodeURIComponent(txid)}`);
    return r.data;
  },
  async registerPixWebhook(c: SicoobCreds, chave: string, url: string): Promise<void> {
    await api(c, 'pix', 'PUT', `/webhook/${encodeURIComponent(chave)}`, { webhookUrl: url });
  },
  /** Teste de conexão: autentica nas duas APIs (não cria nada). */
  async test(c: SicoobCreds): Promise<{ boleto: string; pix: string }> {
    const out = { boleto: 'ok', pix: 'ok' };
    try { await token(c, BOLETO_SCOPES); } catch (e) { out.boleto = (e as Error).message; }
    try { await token(c, PIX_SCOPES); } catch (e) { out.pix = (e as Error).message; }
    return out;
  },
};
