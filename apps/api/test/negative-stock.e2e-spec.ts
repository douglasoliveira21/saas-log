import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule, configureApp } from '../src/app.module';

const PASSWORD = 'Senha#Segura123';
const H = { 'x-dh-csrf': '1' };
const run = Date.now().toString(36);
let seq = 0;
const uid = () => `${run}${++seq}`;

describe('Venda com estoque negativo (liberada por padrão, desligável pelo administrador)', () => {
  let app: INestApplication;
  let owner: ReturnType<typeof request.agent>;
  let seller: ReturnType<typeof request.agent>;
  let wh: string;
  let customer: string;

  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication();
    configureApp(app);
    await app.listen(0);
    owner = request.agent(app.getHttpServer());
    await owner.post('/api/auth/register').set(H).send({ companyName: `Co neg ${run}`, name: 'Dono', email: `neg-${run}@teste.local`, password: PASSWORD }).expect(201);
    const company = await owner.post('/api/companies').set(H).send({ legalName: 'Neg LTDA' }).expect(201);
    const est = await owner.post('/api/establishments').set(H).send({ companyId: company.body.id, kind: 'MATRIZ', name: 'Matriz' }).expect(201);
    wh = (await owner.post('/api/warehouses').set(H).send({ establishmentId: est.body.id, code: 'CD01', name: 'Depósito' }).expect(201)).body.id;
    customer = (await owner.post('/api/customers').set(H).send({ kind: 'PF', name: 'Cliente' }).expect(201)).body.id;
    const roles = Object.fromEntries((await owner.get('/api/roles').expect(200)).body.map((r: any) => [r.key, r.id]));
    const email = `vend-neg-${run}@teste.local`;
    await owner.post('/api/users').set(H).send({ name: 'Vend', email, password: PASSWORD, roleId: roles.salesperson }).expect(201);
    seller = request.agent(app.getHttpServer());
    await seller.post('/api/auth/login').set(H).send({ email, password: PASSWORD }).expect(200);
  });
  afterAll(async () => { await app.close(); });

  const product = async (stock = 0) => {
    const id = (await owner.post('/api/products').set(H).send({ sku: `NEG-${uid()}`, name: 'Item', suggestedPrice: 100, costPrice: 1 }).expect(201)).body.id as string;
    if (stock) await entry(id, stock);
    return id;
  };
  const entry = (productId: string, quantity: number) => owner.post('/api/stock/movements').set(H).send({ productId, warehouseId: wh, type: 'PURCHASE_ENTRY', quantity }).expect(201);
  const balance = async (id: string) => (await owner.get(`/api/stock/balances/${id}`).expect(200)).body.find((b: any) => b.warehouseId === wh);
  const order = async (agent: typeof owner, productId: string, quantity: number) =>
    (await agent.post('/api/sales/orders').set(H).send({ customerId: customer, warehouseId: wh, items: [{ productId, quantity, unitPrice: 100 }], paymentMethod: 'PIX' }).expect(201)).body.id as string;
  const submit = (agent: typeof owner, id: string) => agent.post(`/api/sales/orders/${id}/submit`).set(H);
  const advance = (id: string, to: string) => owner.post(`/api/sales/orders/${id}/advance`).set(H).send({ to });
  const setting = (v: boolean) => owner.put('/api/settings').set(H).send({ 'sales.allowNegativeStock': v });

  it('por padrão o vendedor vende sem saldo, envia e o estoque fica negativo; a entrada repõe', async () => {
    expect((await owner.get('/api/settings').expect(200)).body['sales.allowNegativeStock']).toBe(true);
    const p = await product(2);
    const id = await order(seller, p, 5);
    expect((await submit(seller, id).expect(200)).body.status).toBe('CONFIRMED');
    expect(await balance(p)).toMatchObject({ onHand: 2, reserved: 5, available: -3 });
    await entry(p, 1); // entrada parcial é aceita mesmo continuando negativo
    expect(await balance(p)).toMatchObject({ onHand: 3, available: -2 });
    for (const to of ['PICKING', 'PACKED', 'SHIPPED']) await advance(id, to).expect(200);
    expect(await balance(p)).toMatchObject({ onHand: -2, reserved: 0, available: -2 });
    // saída manual e bloqueio continuam exigindo saldo
    await owner.post('/api/stock/movements').set(H).send({ productId: p, warehouseId: wh, type: 'LOSS', quantity: 1, reason: 'perda' }).expect(409);
    await owner.post('/api/stock/blocks').set(H).send({ productId: p, warehouseId: wh, quantity: 1, reason: 'qualidade' }).expect(409);
    await entry(p, 10);
    expect(await balance(p)).toMatchObject({ onHand: 8, available: 8 });
  });

  it('produto que nunca teve entrada também pode ser vendido, e o pedido cancelado devolve o disponível', async () => {
    const p = await product();
    const id = await order(owner, p, 4);
    await submit(owner, id).expect(200);
    expect(await balance(p)).toMatchObject({ onHand: 0, reserved: 4, available: -4 });
    await owner.post(`/api/sales/orders/${id}/cancel`).set(H).send({ reason: 'desistiu' }).expect(200);
    expect(await balance(p)).toMatchObject({ reserved: 0, available: 0 });
  });

  it('produto com controle de lote continua exigindo saldo; não liga lote em produto negativo', async () => {
    const tracked = await product();
    await owner.put(`/api/stock/lots/tracking/${tracked}`).set(H).send({ enabled: true }).expect(200);
    const r = await submit(owner, await order(owner, tracked, 1)).expect(409);
    expect(r.body.message).toMatch(/insuficiente/i);
    const p = await product();
    await submit(owner, await order(owner, p, 1)).expect(200);
    await owner.put(`/api/stock/lots/tracking/${p}`).set(H).send({ enabled: true }).expect(409);
  });

  it('só o administrador desliga; desligado, a venda sem saldo é recusada', async () => {
    await seller.put('/api/settings').set(H).send({ 'sales.allowNegativeStock': false }).expect(403);
    await setting(false).expect(200);
    const p = await product(1);
    const id = await order(seller, p, 2);
    expect((await submit(seller, id).expect(409)).body.message).toMatch(/Estoque insuficiente/);
    expect(await balance(p)).toMatchObject({ reserved: 0, available: 1 });
    await setting(true).expect(200);
    await submit(seller, id).expect(200);
  });
});
