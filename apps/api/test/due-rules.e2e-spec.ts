import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule, configureApp } from '../src/app.module';
import { localToday } from '../src/sales/cutoff';
import { boletoPlan, nextDueDates } from '../src/sales/payment';

const PASSWORD = 'Senha#Segura123';
const H = { 'x-dh-csrf': '1' };
const run = Date.now().toString(36);
let seq = 0;
const uid = () => `${run}${++seq}`;

describe('Regras de vencimento do boleto (padrão, vendedor e cliente) e endereço no pedido', () => {
  let app: INestApplication;
  let owner: ReturnType<typeof request.agent>;
  let seller: ReturnType<typeof request.agent>;
  let wh: string;
  let product: string;
  let sellerId: string;

  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication();
    configureApp(app);
    await app.listen(0);
    owner = request.agent(app.getHttpServer());
    await owner.post('/api/auth/register').set(H).send({ companyName: `Co due ${run}`, name: 'Dono', email: `due-${run}@teste.local`, password: PASSWORD }).expect(201);
    const company = await owner.post('/api/companies').set(H).send({ legalName: 'Due LTDA' }).expect(201);
    const est = await owner.post('/api/establishments').set(H).send({ companyId: company.body.id, kind: 'MATRIZ', name: 'Matriz' }).expect(201);
    wh = (await owner.post('/api/warehouses').set(H).send({ establishmentId: est.body.id, code: 'CD01', name: 'Depósito' }).expect(201)).body.id;
    product = (await owner.post('/api/products').set(H).send({ sku: `DUE-${run}`, name: 'Item', suggestedPrice: 100, costPrice: 1 }).expect(201)).body.id;
    await owner.post('/api/stock/movements').set(H).send({ productId: product, warehouseId: wh, type: 'PURCHASE_ENTRY', quantity: 100 }).expect(201);

    const roles = Object.fromEntries((await owner.get('/api/roles').expect(200)).body.map((r: any) => [r.key, r.id]));
    const email = `vend-due-${run}@teste.local`;
    await owner.post('/api/users').set(H).send({ name: 'Vend', email, password: PASSWORD, roleId: roles.salesperson }).expect(201);
    seller = request.agent(app.getHttpServer());
    await seller.post('/api/auth/login').set(H).send({ email, password: PASSWORD }).expect(200);
  });
  afterAll(async () => { await app.close(); });

  const customer = async (extra: object = {}) => { const id = (await owner.post('/api/customers').set(H).send({ kind: 'PF', name: `Cli ${uid()}`, ...extra }).expect(201)).body.id as string; await owner.put(`/api/customers/${id}/credit-approval`).set(H).send({ approved: true }).expect(200); return id; };
  const order = (agent: typeof owner, customerId: string, pay: object = {}) =>
    agent.post('/api/sales/orders').set(H).send({ customerId, warehouseId: wh, items: [{ productId: product, quantity: 1, unitPrice: 100 }], paymentMethod: 'BOLETO', ...pay });
  const read = async (id: string) => (await owner.get(`/api/sales/orders/${id}`).expect(200)).body;
  const save = (body: object) => owner.put('/api/payment-due-rules').set(H).send(body);
  const next = (days: number[], count = 1) => nextDueDates(localToday(), { days, minDays: 1 }, count);
  const day = (v: string) => String(v).slice(0, 10);

  it('só o administrador define regras; valida os dias e substitui a regra do mesmo alvo', async () => {
    await seller.put('/api/payment-due-rules').set(H).send({ days: [10] }).expect(403);
    await seller.get('/api/payment-due-rules').expect(403);
    await save({ days: [] }).expect(400);
    await save({ days: [32] }).expect(400);
    const a = (await save({ days: [10] }).expect(200)).body.id;
    const b = (await save({ days: [20] }).expect(200)).body.id;
    expect(b).toBe(a);
    expect((await owner.get('/api/payment-due-rules').expect(200)).body).toHaveLength(1);
  });

  it('prioridade cliente > vendedor > padrão', async () => {
    const c = await customer();
    const own = await customer();
    await seller.post('/api/sales/orders').set(H).send({ customerId: c, warehouseId: wh, items: [{ productId: product, quantity: 1, unitPrice: 100 }] }).expect(201); // cria o cadastro de vendedor
    sellerId = (await owner.get('/api/salespeople').expect(200)).body.find((s: any) => s.name === 'Vend').id;
    await save({ days: [20] }).expect(200);
    const ask = async (id: string) => (await seller.get(`/api/sales/due-rule?customerId=${id}`).expect(200)).body;
    expect((await ask(c)).rule).toMatchObject({ source: 'DEFAULT', days: [20] });
    await save({ salespersonId: sellerId, days: [5], locked: true }).expect(200);
    expect(await ask(c)).toMatchObject({ rule: { source: 'SALESPERSON', days: [5], locked: true }, canOverride: false, dates: expect.arrayContaining(next([5])) });
    await save({ customerId: own, days: [15, 28] }).expect(200);
    expect((await ask(own)).rule).toMatchObject({ source: 'CUSTOMER', days: [15, 28] });
    await save({ customerId: own, salespersonId: sellerId, days: [1] }).expect(400);
  });

  it('regra travada: o pedido do vendedor usa a data da regra, que só o administrador altera', async () => {
    const c = await customer(); // vale a regra travada do vendedor (dia 5)
    const [expected, other] = next([5], 2);
    const refused = await order(seller, c, { firstDueDate: other }).expect(400);
    expect(refused.body.message).toContain(expected.split('-').reverse().join('/'));
    const id = (await order(seller, c, { installments: 3, intervalDays: 7 }).expect(201)).body.id;
    const d = await read(id);
    expect(day(d.firstDueDate)).toBe(expected);
    expect(d).toMatchObject({ dueDay: 5, installmentIntervalDays: 30 });
    await seller.post(`/api/sales/orders/${id}/submit`).set(H).expect(200);
    const plan = boletoPlan(10000, 3, new Date(`${expected}T00:00:00Z`), 30, 5).map((p) => p.due.toISOString().slice(0, 10));
    expect((await read(id)).installments.map((t: any) => day(t.dueDate))).toEqual(plan);
    expect(plan.every((x) => x.endsWith('-05'))).toBe(true);
    // administrador pode vender em nome do vendedor com outra data
    await order(owner, c, { salespersonId: sellerId, firstDueDate: other }).expect(201);
  });

  it('data alterada pelo administrador continua no rascunho quando o vendedor o edita', async () => {
    const c = await customer();
    const other = next([5], 2)[1];
    const id = (await order(seller, c).expect(201)).body.id;
    const body = { customerId: c, warehouseId: wh, items: [{ productId: product, quantity: 2, unitPrice: 100 }], paymentMethod: 'BOLETO', firstDueDate: other };
    await seller.put(`/api/sales/orders/${id}`).set(H).send(body).expect(400);
    await owner.put(`/api/sales/orders/${id}`).set(H).send({ ...body, salespersonId: sellerId }).expect(200);
    await seller.put(`/api/sales/orders/${id}`).set(H).send(body).expect(200);
    expect(day((await read(id)).firstDueDate)).toBe(other);
  });

  it('removida a regra, volta a exigir a data digitada', async () => {
    for (const r of (await owner.get('/api/payment-due-rules').expect(200)).body) await owner.delete(`/api/payment-due-rules/${r.id}`).set(H).expect(200);
    await order(seller, await customer()).expect(400);
  });

  it('o pedido e a impressão trazem o endereço completo do cliente', async () => {
    const address = { zipCode: '01001-000', street: 'Praça da Sé', number: '100', district: 'Sé', city: 'São Paulo', state: 'SP' };
    const c = await customer(address);
    const id = (await order(owner, c, { paymentMethod: 'PIX' }).expect(201)).body.id;
    const expected = { street: 'Praça da Sé', number: '100', district: 'Sé', city: 'São Paulo', state: 'SP' };
    expect((await read(id)).customer).toMatchObject(expected);
    expect((await owner.get(`/api/sales/orders/${id}/print`).expect(200)).body.order.customer).toMatchObject(expected);
  });
});
