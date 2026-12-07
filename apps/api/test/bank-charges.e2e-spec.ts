import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import request from 'supertest';
import { AppModule, configureApp } from '../src/app.module';
import { bankWebhookToken } from '../src/finance/bank-charges.service';
import { boletoBody, clearSicoobTokens } from '../src/finance/sicoob';
import { Mailer } from '../src/notify/mailer';

const PASSWORD = 'Senha#Segura123';
const H = { 'x-dh-csrf': '1' };
const run = Date.now().toString(36);
const PDF = Buffer.from('%PDF-1.4 boleto de teste %%EOF');

/** Sicoob falso: token, boletos (v3) e Pix (v2). Guarda as chamadas para conferência. */
class MockSicoob {
  server!: Server; base = '';
  calls: { method: string; path: string; body: any; headers: IncomingMessage['headers'] }[] = [];
  boletoStatus = new Map<string, string>();
  pixStatus = new Map<string, { status: string; valor?: string }>();
  failAuth = false; seq = 1000; boletoWebhook = false;
  async start() {
    this.server = createServer((req, res) => {
      let raw = ''; req.on('data', (c) => (raw += c)); req.on('end', () => this.handle(req, res, raw));
    });
    await new Promise<void>((r) => this.server.listen(0, r));
    this.base = `http://127.0.0.1:${(this.server.address() as { port: number }).port}`;
  }
  stop() { return new Promise<void>((r) => this.server.close(() => r())); }
  private json(res: ServerResponse, status: number, body?: unknown) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(body === undefined ? '' : JSON.stringify(body)); }
  private handle(req: IncomingMessage, res: ServerResponse, raw: string) {
    const u = new URL(req.url!, this.base);
    let body: any = raw; try { body = raw && req.headers['content-type']?.includes('json') ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw)); } catch { /* */ }
    this.calls.push({ method: req.method!, path: u.pathname + u.search, body, headers: req.headers });
    if (u.pathname === '/token') return this.failAuth ? this.json(res, 401, { error: 'unauthorized_client', error_description: 'Client inválido' }) : this.json(res, 200, { access_token: `tok-${body.scope.length}`, expires_in: 300 });
    if (req.headers.authorization?.startsWith('Bearer tok-') !== true || !req.headers.client_id) return this.json(res, 401, { mensagens: [{ mensagem: 'sem token' }] });
    if (req.method === 'POST' && u.pathname === '/cobranca/boletos') {
      if (body.pagador?.nome === 'RECUSAR') return this.json(res, 400, { mensagens: [{ mensagem: 'Pagador inválido', codigo: '123' }] });
      if (body.pagador?.nome === 'SEM PIX' && body.codigoCadastrarPIX === 1) return this.json(res, 400, { mensagens: [{ mensagem: 'Beneficiário não habilitado para utilizar o Pix.', codigo: '4321' }] });
      const nn = String(++this.seq); this.boletoStatus.set(nn, 'Em Aberto');
      return this.json(res, 200, { resultado: { ...body, nossoNumero: Number(nn), linhaDigitavel: `7569${nn}`.padEnd(47, '0'), codigoBarras: `7569${nn}`.padEnd(44, '1'), pdfBoleto: PDF.toString('base64'), qrCode: body.codigoCadastrarPIX === 1 ? `000201PIXBOLETO${nn}` : undefined } });
    }
    if (req.method === 'GET' && u.pathname === '/cobranca/boletos') {
      const nn = u.searchParams.get('nossoNumero')!; const s = this.boletoStatus.get(nn);
      if (!s) return this.json(res, 204);
      return this.json(res, 200, { resultado: { nossoNumero: Number(nn), situacaoBoleto: s, listaHistorico: s === 'Liquidado' ? [{ dataHistorico: '2026-12-02', tipoHistorico: '5', descricaoHistorico: 'LIQUIDAÇÃO - PAGAMENTO' }] : [] } });
    }
    if (req.method === 'GET' && u.pathname === '/cobranca/boletos/segunda-via') return this.json(res, 200, { resultado: { pdfBoleto: PDF.toString('base64') } });
    const baixa = /^\/cobranca\/boletos\/(\d+)\/baixar$/.exec(u.pathname);
    if (req.method === 'POST' && baixa) { this.boletoStatus.set(baixa[1], 'Baixado'); res.writeHead(204); return res.end(); }
    if (req.method === 'POST' && u.pathname === '/cobranca/webhooks') {
      // o Sicoob aceita um único aviso por cliente, tipo e período de movimento
      if (this.boletoWebhook) return this.json(res, 400, { mensagens: [{ mensagem: 'Já existe um webhook cadastrado para o cliente 3700941, tipo de movimento e período de movimento informado.', codigo: '400' }] });
      this.boletoWebhook = true;
      return this.json(res, 201, { resultado: { idWebhook: 77 } });
    }
    if (req.method === 'POST' && u.pathname === '/pix/cob') {
      const txid = `tx${++this.seq}`.padEnd(26, 'a'); this.pixStatus.set(txid, { status: 'ATIVA' });
      return this.json(res, 201, { txid, status: 'ATIVA', brcode: `00020126PIX${txid}`, valor: body.valor, chave: body.chave });
    }
    const cob = /^\/pix\/cob\/(\w+)$/.exec(u.pathname);
    if (req.method === 'GET' && cob) {
      const p = this.pixStatus.get(cob[1]); if (!p) return this.json(res, 404, { title: 'Not found', detail: 'cobrança não encontrada' });
      return this.json(res, 200, { txid: cob[1], status: p.status, pix: p.valor ? [{ endToEndId: 'E123', valor: p.valor, horario: '2026-12-02T15:00:00Z' }] : [] });
    }
    if (req.method === 'PUT' && /^\/pix\/webhook\//.test(u.pathname)) return this.json(res, 204);
    return this.json(res, 404, { mensagens: [{ mensagem: `rota falsa inexistente ${req.method} ${u.pathname}` }] });
  }
}

describe('Boleto e Pix pelo Sicoob: emissão, PDF, QR, baixa automática, cancelamento e webhook', () => {
  let app: INestApplication; let admin: PrismaClient;
  const bank = new MockSicoob();
  const agent = () => request.agent(app.getHttpServer());
  type Agent = ReturnType<typeof agent>;
  let owner: Agent; let other: Agent; let tenantId: string; let accountId: string; let customer: string; let noAddress: string;

  const title = async (customerId: string, amount: number, desc = 'Venda 123') =>
    (await owner.post('/api/finance/titles').set(H).send({ direction: 'RECEIVABLE', description: desc, amount, dueDate: new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10), customerId, documentRef: 'PED-77' }).expect(201)).body.ids[0] as string;
  const config = (extra: object = {}) => owner.put('/api/finance/bank-integration').set(H).send({ provider: 'SICOOB', environment: 'PRODUCTION', clientId: '45755f34-test', certificateBase64: Buffer.from('pfx-falso').toString('base64'), certificatePassword: 'x', cooperative: '4092', accountNumber: '69.697-8', clientNumber: '123456', pixKey: 'financeiro@empresa.test', settlementAccountId: accountId, finePct: 2, interestMonthPct: 1, enabled: true, ...extra });

  beforeAll(async () => {
    await bank.start();
    Object.assign(process.env, { SICOOB_AUTH_URL: `${bank.base}/token`, SICOOB_BOLETO_URL: `${bank.base}/cobranca`, SICOOB_PIX_URL: `${bank.base}/pix` });
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication(); configureApp(app); await app.listen(0);
    admin = new PrismaClient({ datasources: { db: { url: process.env.DIRECT_URL } } });
    owner = agent();
    tenantId = (await owner.post('/api/auth/register').set(H).send({ companyName: `Geber Teste ${run}`, name: 'Dono', email: `bk-${run}@teste.local`, password: PASSWORD }).expect(201)).body.tenantId;
    other = agent();
    await other.post('/api/auth/register').set(H).send({ companyName: `Outra ${run}`, name: 'Outro', email: `bk2-${run}@teste.local`, password: PASSWORD }).expect(201);
    accountId = (await owner.post('/api/finance/accounts').set(H).send({ name: 'Sicoob', kind: 'BANK' }).expect(201)).body.id;
    customer = (await owner.post('/api/customers').set(H).send({ kind: 'PJ', name: 'Cliente Boleto Ltda', document: '11222333000181', email: `cli-${run}@teste.local`, zipCode: '30110-000', street: 'Rua das Flores', number: '10', district: 'Centro', city: 'Belo Horizonte', state: 'MG' }).expect(201)).body.id;
    noAddress = (await owner.post('/api/customers').set(H).send({ kind: 'PF', name: 'Sem Endereço', document: '52998224725' }).expect(201)).body.id;
  });
  afterAll(async () => { for (const k of ['SICOOB_AUTH_URL', 'SICOOB_BOLETO_URL', 'SICOOB_PIX_URL']) delete process.env[k]; await admin.$disconnect(); await app.close(); await bank.stop(); });
  beforeEach(() => { clearSicoobTokens(); bank.failAuth = false; });

  it('monta o boleto como a documentação v3 pede (modalidade 1, multa/juros após o vencimento, limites de tamanho)', () => {
    const b = boletoBody({ numeroCliente: 1, numeroContaCorrente: 2, seuNumero: 'X'.repeat(30), identificacaoBoletoEmpresa: 'Y'.repeat(40), valor: 10.005, dataEmissao: '2026-12-01', dataVencimento: '2026-12-10', numeroParcela: 120, multaPct: 2, jurosMesPct: 0, comPix: true, mensagens: ['a'.repeat(60)], pagador: { numeroCpfCnpj: '1', nome: 'N'.repeat(80), endereco: 'E', bairro: 'B', cidade: 'C', cep: '30110000', uf: 'MG' } });
    expect(b).toMatchObject({ codigoModalidade: 1, codigoEspecieDocumento: 'DM', tipoMulta: 2, dataMulta: '2026-12-11', valorMulta: 2, tipoJurosMora: 3, numeroParcela: 99, codigoCadastrarPIX: 1, gerarPdf: true, tipoDesconto: 0 });
    expect(b.seuNumero).toHaveLength(18); expect(b.identificacaoBoletoEmpresa).toHaveLength(25); expect(b.pagador.nome).toHaveLength(50); expect(b.mensagensInstrucao[0]).toHaveLength(40);
  });

  it('configuração: credenciais nunca voltam; ativar exige os dados mínimos', async () => {
    await owner.put('/api/finance/bank-integration').set(H).send({ provider: 'SICOOB', environment: 'PRODUCTION', enabled: true }).expect(400);
    const r = (await config().expect(200)).body;
    expect(r).toMatchObject({ enabled: true, hasClientId: true, hasCertificate: true, clientNumber: '123456', finePct: 2, interestMonthPct: 1, boletoWithPix: true });
    expect(JSON.stringify(r)).not.toContain('45755f34');
    const row = await admin.bankIntegration.findUniqueOrThrow({ where: { tenantId } });
    expect(row.clientIdEnc).not.toContain('45755f34');
  });

  it('teste de conexão mostra o motivo quando o Sicoob recusa', async () => {
    bank.failAuth = true;
    const r = (await owner.post('/api/finance/bank-integration/test').set(H).expect(200)).body;
    expect(r.boleto).toMatch(/recusou a autenticação \(401\).*Client inválido/);
    bank.failAuth = false; clearSicoobTokens();
    expect((await owner.post('/api/finance/bank-integration/test').set(H).expect(200)).body).toMatchObject({ boleto: 'ok', pix: 'ok' });
    const tok = bank.calls.filter((c) => c.path === '/token').at(-1)!;
    expect(tok.body).toMatchObject({ grant_type: 'client_credentials', client_id: '45755f34-test' });
  });

  it('cliente sem endereço: recusa antes de chamar o banco', async () => {
    const t = await title(noAddress, 50);
    const before = bank.calls.length;
    const r = await owner.post(`/api/finance/titles/${t}/boleto`).set(H).expect(400);
    expect(r.body.message).toMatch(/endereço.*bairro.*cidade.*CEP.*UF/);
    expect(bank.calls.filter((c) => c.path.startsWith('/cobranca')).length).toBe(bank.calls.slice(0, before).filter((c) => c.path.startsWith('/cobranca')).length);
  });

  it('boleto: emite uma vez, PDF e QR, não duplica; o pagamento baixa o título sozinho (via webhook)', async () => {
    await owner.put('/api/notifications/rules/BOLETO_ISSUED').set(H).send({ emailEnabled: true }).expect(200);
    Mailer.outbox.length = 0;
    const t = await title(customer, 150.5);
    const c = (await owner.post(`/api/finance/titles/${t}/boleto`).set(H).expect(201)).body;
    expect(c).toMatchObject({ kind: 'BOLETO', status: 'ISSUED', amount: 150.5, hasPdf: true });
    expect(c.digitableLine).toHaveLength(47); expect(c.pixCopyPaste).toMatch(/^000201PIXBOLETO/);
    const sent = bank.calls.find((x) => x.method === 'POST' && x.path === '/cobranca/boletos' && x.body.valor === 150.5)!;
    expect(sent.body).toMatchObject({ numeroCliente: 123456, numeroContaCorrente: 696978, codigoModalidade: 1, tipoMulta: 2, valorMulta: 2, tipoJurosMora: 2, valorJurosMora: 1, pagador: { numeroCpfCnpj: '11222333000181', cep: '30110000', uf: 'MG' } });
    expect(sent.headers.client_id).toBe('45755f34-test');
    await owner.post(`/api/finance/titles/${t}/boleto`).set(H).expect(409);
    const pdf = await owner.get(`/api/finance/charges/${c.id}/pdf`).expect(200);
    expect(pdf.headers['content-type']).toBe('application/pdf'); expect(Buffer.from(pdf.body).toString()).toContain('%PDF');
    const qr = await owner.get(`/api/finance/charges/${c.id}/qr`).expect(200);
    expect(qr.headers['content-type']).toBe('image/png');
    // dados para o boleto com comprovante de entrega (layout do Sicoob montado pelo sistema)
    const pr = (await owner.get(`/api/finance/charges/${c.id}/print`).expect(200)).body;
    expect(pr).toMatchObject({ ourNumber: c.ourNumber, digitableLine: c.digitableLine, barcode: c.barcode, amount: 150.5, hasPix: true, beneficiary: { code: '123456' }, payer: { document: '11222333000181', zipCode: expect.stringMatching(/30110/) } });
    expect(pr.instructions).toEqual(['Após o vencimento cobrar multa de 2%', 'Após o vencimento cobrar juros de mora de 1% ao mês']);
    await other.get(`/api/finance/charges/${c.id}/print`).expect(404);
    // e-mail ao cliente com o PDF
    await owner.post('/api/notifications/run').set(H).expect(200);
    const mail = Mailer.outbox.find((m) => m.to === `cli-${run}@teste.local` && m.subject.startsWith('Boleto'))!;
    expect(mail.text).toContain(c.digitableLine);
    expect(mail.attachments?.map((a) => a.filename)).toEqual([`boleto-${c.ourNumber}.pdf`]);
    // outra empresa não vê
    await other.get(`/api/finance/charges/${c.id}`).expect(404);
    // webhook: token errado → 404; certo → confere no Sicoob e baixa
    await request(app.getHttpServer()).post(`/api/bank-webhooks/sicoob/${tenantId}/${'0'.repeat(40)}`).send({}).expect(404);
    bank.boletoStatus.set(c.ourNumber, 'Liquidado');
    await request(app.getHttpServer()).post(`/api/bank-webhooks/sicoob/${tenantId}/${bankWebhookToken(tenantId)}`).send({ qualquer: 'coisa' }).expect(200);
    let paid: any;
    for (let i = 0; i < 40 && paid?.status !== 'PAID'; i++) { await new Promise((r) => setTimeout(r, 100)); paid = (await owner.get(`/api/finance/charges/${c.id}`).expect(200)).body; }
    expect(paid).toMatchObject({ status: 'PAID', paidAmount: 150.5 });
    const tt = await admin.financialTitle.findUniqueOrThrow({ where: { id: t }, include: { settlements: true } });
    expect(tt.status).toBe('PAID');
    expect(tt.settlements).toHaveLength(1); expect(tt.settlements[0].accountId).toBe(accountId); expect(tt.settlements[0].paidAt.toISOString().slice(0, 10)).toBe('2026-12-02');
    // conferir de novo não baixa duas vezes
    await owner.post(`/api/finance/charges/${c.id}/refresh`).set(H).expect(200);
    expect(await admin.financialSettlement.count({ where: { titleId: t } })).toBe(1);
  });

  it('cancelar boleto: comanda a baixa no Sicoob e libera emitir outro', async () => {
    const t = await title(customer, 80);
    const c = (await owner.post(`/api/finance/titles/${t}/boleto`).set(H).expect(201)).body;
    expect((await owner.post(`/api/finance/charges/${c.id}/cancel`).set(H).expect(200)).body.status).toBe('CANCELLED');
    expect(bank.calls.some((x) => x.method === 'POST' && x.path === `/cobranca/boletos/${c.ourNumber}/baixar` && x.body.numeroCliente === 123456)).toBe(true);
    expect((await owner.post(`/api/finance/titles/${t}/boleto`).set(H).expect(201)).body.status).toBe('ISSUED');
  });

  it('erro do Sicoob aparece claro e a cobrança fica como falha (sem bloquear nova tentativa)', async () => {
    const bad = (await owner.post('/api/customers').set(H).send({ kind: 'PJ', name: 'RECUSAR', document: '11444777000161', zipCode: '30110-000', street: 'Rua', number: '1', district: 'Centro', city: 'BH', state: 'MG' }).expect(201)).body.id;
    const t = await title(bad, 20);
    const r = await owner.post(`/api/finance/titles/${t}/boleto`).set(H).expect(400);
    expect(r.body.message).toMatch(/Sicoob respondeu 400: Pagador inválido/);
    const list = (await owner.get(`/api/finance/titles/${t}/charges`).expect(200)).body;
    expect(list[0]).toMatchObject({ status: 'FAILED' });
  });

  it('conta sem Pix no boleto: emite o boleto normal (sem QR Code) e avisa', async () => {
    const c0 = (await owner.post('/api/customers').set(H).send({ kind: 'PJ', name: 'SEM PIX', document: '04252011000110', zipCode: '30110-000', street: 'Rua', number: '1', district: 'Centro', city: 'BH', state: 'MG' }).expect(201)).body.id;
    const c = (await owner.post(`/api/finance/titles/${await title(c0, 27)}/boleto`).set(H).expect(201)).body;
    expect(c).toMatchObject({ status: 'ISSUED', pixCopyPaste: null });
    expect(c.error).toMatch(/sem QR Code Pix/);
    const tries = bank.calls.filter((x) => x.path === '/cobranca/boletos' && x.method === 'POST' && x.body.valor === 27).map((x) => x.body.codigoCadastrarPIX);
    expect(tries).toEqual([1, 2]);
  });

  it('Pix: copia e cola + QR; quando concluído, baixa o título com o valor recebido', async () => {
    const t = await title(customer, 42.1, 'Pedido Pix');
    const c = (await owner.post(`/api/finance/titles/${t}/pix`).set(H).expect(201)).body;
    expect(c).toMatchObject({ kind: 'PIX', status: 'ISSUED' }); expect(c.pixCopyPaste).toMatch(/^00020126PIX/);
    const sent = bank.calls.find((x) => x.path === '/pix/cob' && x.body.valor.original === '42.10')!;
    expect(sent.body).toMatchObject({ chave: 'financeiro@empresa.test', devedor: { cnpj: '11222333000181', nome: 'Cliente Boleto Ltda' } });
    expect(sent.body.calendario.expiracao).toBeGreaterThan(3600);
    await owner.get(`/api/finance/charges/${c.id}/qr`).expect(200);
    expect((await owner.post(`/api/finance/charges/${c.id}/refresh`).set(H).expect(200)).body.status).toBe('ISSUED');
    bank.pixStatus.set(c.txid, { status: 'CONCLUIDA', valor: '42.10' });
    expect((await owner.post(`/api/finance/charges/${c.id}/refresh`).set(H).expect(200)).body).toMatchObject({ status: 'PAID', paidAmount: 42.1 });
    expect((await admin.financialTitle.findUniqueOrThrow({ where: { id: t } })).status).toBe('PAID');
  });

  it('cadastra os webhooks no Sicoob com o endereço assinado desta empresa', async () => {
    const r = (await owner.post('/api/finance/bank-integration/webhooks').set(H).expect(200)).body;
    expect(r).toMatchObject({ boleto: 'ok', pix: 'ok' });
    const w = bank.calls.find((x) => x.path === '/cobranca/webhooks')!;
    expect(w.body).toMatchObject({ codigoTipoMovimento: 7, codigoPeriodoMovimento: 1 });
    expect(w.body.url).toContain(`/api/bank-webhooks/sicoob/${tenantId}/${bankWebhookToken(tenantId)}`);
    expect(r.config.webhookRegisteredAt).toBeTruthy();

    // cadastrar de novo: o Sicoob recusa (já existe) e o aviso já cadastrado por este sistema continua valendo
    const again = (await owner.post('/api/finance/bank-integration/webhooks').set(H).expect(200)).body;
    expect(again).toMatchObject({ boleto: 'ok', pix: 'ok' });
    expect(again.config.webhookRegisteredAt).toBe(r.config.webhookRegisteredAt);
  });

  it('multa: até 10% (aviso em português), a mesma para CNPJ e CPF', async () => {
    const r = await config({ finePct: 12 }).expect(400);
    expect(JSON.stringify(r.body.message)).toMatch(/Multa: no máximo 10%/);
    expect(JSON.stringify((await config({ interestMonthPct: 11 }).expect(400)).body.message)).toMatch(/no máximo 10% ao mês/);
    expect((await config({ interestMonthPct: 3 }).expect(200)).body.interestMonthPct).toBe(3);
    await config({ finePct: 5 }).expect(200);
    const pf = (await owner.post('/api/customers').set(H).send({ kind: 'PF', name: 'Pessoa Física', document: '39053344705', zipCode: '30110-000', street: 'Rua', number: '1', district: 'Centro', city: 'BH', state: 'MG' }).expect(201)).body.id;
    await owner.post(`/api/finance/titles/${await title(pf, 33)}/boleto`).set(H).expect(201);
    await owner.post(`/api/finance/titles/${await title(customer, 34)}/boleto`).set(H).expect(201);
    const sent = (v: number) => bank.calls.find((x) => x.method === 'POST' && x.path === '/cobranca/boletos' && x.body.valor === v)!.body;
    expect(sent(33)).toMatchObject({ tipoMulta: 2, valorMulta: 5 });
    expect(sent(34)).toMatchObject({ tipoMulta: 2, valorMulta: 5 });
    await config().expect(200);
  });

  it('sem permissão de financeiro não emite', async () => {
    const roles = Object.fromEntries((await owner.get('/api/roles').expect(200)).body.map((x: any) => [x.key, x.id]));
    const email = `vend-bk-${run}@teste.local`;
    await owner.post('/api/users').set(H).send({ name: 'Vend', email, password: PASSWORD, roleId: roles.salesperson }).expect(201);
    const seller = agent(); await seller.post('/api/auth/login').set(H).send({ email, password: PASSWORD }).expect(200);
    const t = await title(customer, 10);
    await seller.post(`/api/finance/titles/${t}/boleto`).set(H).expect(403);
  });

  it('no pedido de venda: o vendedor emite os boletos de todas as parcelas e abre o PDF; outro vendedor não vê', async () => {
    const roles = Object.fromEntries((await owner.get('/api/roles').expect(200)).body.map((x: any) => [x.key, x.id]));
    const login = async (email: string) => { await owner.post('/api/users').set(H).send({ name: email.slice(0, 8), email, password: PASSWORD, roleId: roles.salesperson }).expect(201); const a = agent(); await a.post('/api/auth/login').set(H).send({ email, password: PASSWORD }).expect(200); return a; };
    const seller = await login(`v1-${run}@teste.local`); const other = await login(`v2-${run}@teste.local`);
    const company = await owner.post('/api/companies').set(H).send({ legalName: 'BK LTDA', tradeName: 'BK', taxRegime: 'SIMPLES_NACIONAL' }).expect(201);
    const est = await owner.post('/api/establishments').set(H).send({ companyId: company.body.id, kind: 'MATRIZ', name: 'Matriz', cnpj: '45723174000110', zipCode: '30110-000', city: 'Belo Horizonte', state: 'MG', street: 'Rua A', number: '1', district: 'Centro' }).expect(201);
    const wh = (await owner.post('/api/warehouses').set(H).send({ establishmentId: est.body.id, code: 'CD01', name: 'Depósito' }).expect(201)).body.id;
    const product = (await owner.post('/api/products').set(H).send({ sku: `BK-${run}`, name: 'Parafuso', costPrice: 10, suggestedPrice: 50 }).expect(201)).body.id;
    await owner.post('/api/stock/movements').set(H).send({ productId: product, warehouseId: wh, type: 'PURCHASE_ENTRY', quantity: 100 }).expect(201);
    await owner.put(`/api/customers/${customer}/credit-approval`).set(H).send({ approved: true }).expect(200);
    const due = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
    const o = (await seller.post('/api/sales/orders').set(H).send({ paymentMethod: 'BOLETO', installments: 2, firstDueDate: due, customerId: customer, warehouseId: wh, items: [{ productId: product, quantity: 2, unitPrice: 50 }] }).expect(201)).body.id;
    await seller.post(`/api/sales/orders/${o}/submit`).set(H).expect(200);
    const before = (await seller.get(`/api/sales/orders/${o}/charges`).expect(200)).body;
    expect(before).toMatchObject({ enabled: true, boleto: true, pix: true, charges: [] });
    await other.get(`/api/sales/orders/${o}/charges`).expect(404);
    const r = (await seller.post(`/api/sales/orders/${o}/sicoob/boletos`).set(H).expect(200)).body;
    expect(r).toMatchObject({ issued: 2, total: 2, failed: [] });
    expect((await seller.post(`/api/sales/orders/${o}/sicoob/boletos`).set(H).expect(200)).body.issued).toBe(0); // não duplica
    const after = (await seller.get(`/api/sales/orders/${o}/charges`).expect(200)).body.charges;
    expect(after).toHaveLength(2); expect(after.every((c: any) => c.kind === 'BOLETO' && c.status === 'ISSUED')).toBe(true);
    const pdf = await seller.get(`/api/sales/orders/${o}/charges/${after[0].id}/pdf`).expect(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    await other.get(`/api/sales/orders/${o}/charges/${after[0].id}/pdf`).expect(404);
    const pr = (await seller.get(`/api/sales/orders/${o}/charges/${after[0].id}/print`).expect(200)).body;
    expect(pr).toMatchObject({ installment: '1/2', digitableLine: after[0].digitableLine }); expect(typeof pr.orderNumber).toBe('number');
    await other.get(`/api/sales/orders/${o}/charges/${after[0].id}/print`).expect(404);
    // cobrança de outro pedido não abre por este pedido
    const loose = (await owner.post(`/api/finance/titles/${await title(customer, 12)}/pix`).set(H).expect(201)).body;
    await seller.get(`/api/sales/orders/${o}/charges/${loose.id}/qr`).expect(404);
    // Pix de uma parcela pelo pedido
    const titleId = after[0].titleId;
    expect((await seller.post(`/api/sales/orders/${o}/installments/${titleId}/sicoob/pix`).set(H).expect(201)).body.kind).toBe('PIX');
    await seller.post(`/api/sales/orders/${o}/installments/${loose.titleId}/sicoob/boleto`).set(H).expect(400);
  });
});
