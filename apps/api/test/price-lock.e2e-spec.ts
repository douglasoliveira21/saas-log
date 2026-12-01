import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule, configureApp } from '../src/app.module';

const PASSWORD = 'Senha#Segura123';
const H = { 'x-dh-csrf': '1' };
const run = Date.now().toString(36);

describe('Preço travado: só quem tem "sales.price_edit" altera o valor unitário em pedidos e orçamentos', () => {
  let app: INestApplication;
  const agent = () => request.agent(app.getHttpServer());
  type Agent = ReturnType<typeof agent>;
  let owner: Agent; let seller: Agent; let manager: Agent; let sellerSpId: string; let customer: string; let wh: string;
  let p50: string; let noPrice: string;

  const body = (productId: string, over: object = {}, item: object = {}) => ({ paymentMethod: 'CASH', customerId: customer, warehouseId: wh, items: [{ productId, quantity: 2, ...item }], ...over });
  const sellerOrder = (productId: string, item: object = {}, over: object = {}) => seller.post('/api/sales/orders').set(H).send(body(productId, over, item));
  const unit = async (a: Agent, id: string) => Number((await a.get(`/api/sales/orders/${id}`).expect(200)).body.items[0].unitPrice);

  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication(); configureApp(app); await app.listen(0);
    owner = agent();
    await owner.post('/api/auth/register').set(H).send({ companyName: `Preço ${run}`, name: 'Dono', email: `pl-${run}@teste.local`, password: PASSWORD }).expect(201);
    const company = await owner.post('/api/companies').set(H).send({ legalName: 'PL LTDA', tradeName: 'PL', taxRegime: 'SIMPLES_NACIONAL' }).expect(201);
    const est = await owner.post('/api/establishments').set(H).send({ companyId: company.body.id, kind: 'MATRIZ', name: 'Matriz', cnpj: '45723174000110', zipCode: '30110-000', city: 'Belo Horizonte', state: 'MG', street: 'Rua A', number: '1', district: 'Centro' }).expect(201);
    wh = (await owner.post('/api/warehouses').set(H).send({ establishmentId: est.body.id, code: 'CD01', name: 'Depósito' }).expect(201)).body.id;
    p50 = (await owner.post('/api/products').set(H).send({ sku: `PL-${run}`, name: 'Parafuso', costPrice: 10, suggestedPrice: 50, wholesalePrice: 40 }).expect(201)).body.id;
    noPrice = (await owner.post('/api/products').set(H).send({ sku: `PN-${run}`, name: 'Sem preço', costPrice: 10 }).expect(201)).body.id;
    for (const p of [p50, noPrice]) await owner.post('/api/stock/movements').set(H).send({ productId: p, warehouseId: wh, type: 'PURCHASE_ENTRY', quantity: 100 }).expect(201);
    customer = (await owner.post('/api/customers').set(H).send({ kind: 'PF', name: `Cliente ${run}` }).expect(201)).body.id;
    const roles = Object.fromEntries((await owner.get('/api/roles').expect(200)).body.map((x: any) => [x.key, x.id]));
    const login = async (email: string, role: string) => { const u = await owner.post('/api/users').set(H).send({ name: email.slice(0, 6), email, password: PASSWORD, roleId: roles[role] }).expect(201); const a = agent(); await a.post('/api/auth/login').set(H).send({ email, password: PASSWORD }).expect(200); return { a, id: u.body.userId as string }; };
    const s = await login(`pls-${run}@teste.local`, 'salesperson'); seller = s.a;
    manager = (await login(`plm-${run}@teste.local`, 'commercial_manager')).a;
    sellerSpId = (await owner.post('/api/salespeople').set(H).send({ name: 'Vendedor', userId: s.id }).expect(201)).body.id;
  });
  afterAll(async () => { await app.close(); });

  it('o papel de vendedor não tem a permissão; o gerente comercial e o dono têm', async () => {
    const roles = (await owner.get('/api/roles').expect(200)).body as { key: string; permissions: string[] }[];
    expect(roles.find((r) => r.key === 'salesperson')!.permissions).not.toContain('sales.price_edit');
    expect(roles.find((r) => r.key === 'commercial_manager')!.permissions).toContain('sales.price_edit');
    expect(roles.find((r) => r.key === 'owner')!.permissions).toContain('sales.price_edit');
  });

  describe('pedido', () => {
    it('sem informar preço usa o da tabela; informar o mesmo da tabela é aceito', async () => {
      const a = (await sellerOrder(p50).expect(201)).body.id;
      expect(await unit(seller, a)).toBe(50);
      const b = (await sellerOrder(p50, { unitPrice: 50 }).expect(201)).body.id;
      expect(await unit(seller, b)).toBe(50);
    });

    it('preço diferente da tabela é recusado, com a explicação em português', async () => {
      const r = await sellerOrder(p50, { unitPrice: 10 }).expect(400);
      expect(r.body.message).toMatch(/definido pela tabela \(R\$ 50,00\).*não pode ser alterado/);
    });

    it('tabela de atacado: vale o preço de atacado (40), não o de varejo', async () => {
      await sellerOrder(p50, { unitPrice: 40 }, { priceTable: 'WHOLESALE' }).expect(201);
      await sellerOrder(p50, { unitPrice: 50 }, { priceTable: 'WHOLESALE' }).expect(400);
    });

    it('produto sem preço cadastrado: o vendedor não consegue digitar um preço', async () => {
      await sellerOrder(noPrice, { unitPrice: 5 }).expect(400);
      const r = await sellerOrder(noPrice).expect(400);
      expect(r.body.message).toMatch(/sem preço cadastrado.*gerente/);
    });

    it('o desconto continua funcionando dentro do limite (a trava é só no preço unitário)', async () => {
      const id = (await sellerOrder(p50, { unitPrice: 50, discountPct: 3 }).expect(201)).body.id;
      expect(Number((await seller.get(`/api/sales/orders/${id}`).expect(200)).body.items[0].discountPct)).toBe(3);
    });

    it('gerente e dono alteram o preço; o vendedor edita o rascunho mantendo o preço do gerente, mas não muda para outro', async () => {
      const m = (await manager.post('/api/sales/orders').set(H).send(body(p50, { salespersonId: sellerSpId }, { unitPrice: 30 })).expect(201)).body.id;
      expect(await unit(owner, m)).toBe(30);
      const o = (await owner.post('/api/sales/orders').set(H).send(body(p50, { salespersonId: sellerSpId }, { unitPrice: 35 })).expect(201)).body.id;
      // o vendedor altera só a quantidade: o preço 35 já gravado pelo dono continua válido
      await seller.put(`/api/sales/orders/${o}`).set(H).send(body(p50, { salespersonId: sellerSpId }, { unitPrice: 35, quantity: 5 })).expect(200);
      expect(await unit(owner, o)).toBe(35);
      // mas não pode trocar por outro valor
      await seller.put(`/api/sales/orders/${o}`).set(H).send(body(p50, { salespersonId: sellerSpId }, { unitPrice: 20, quantity: 5 })).expect(400);
      // e voltar ao preço da tabela é sempre permitido
      await seller.put(`/api/sales/orders/${o}`).set(H).send(body(p50, { salespersonId: sellerSpId }, { unitPrice: 50, quantity: 5 })).expect(200);
    });

    it('duplicar um pedido copia os preços já aceitos, mesmo feitos por gerente', async () => {
      const o = (await owner.post('/api/sales/orders').set(H).send(body(p50, { salespersonId: sellerSpId }, { unitPrice: 33 })).expect(201)).body.id;
      const copy = (await seller.post(`/api/sales/orders/${o}/duplicate`).set(H).expect(201)).body.id;
      expect(await unit(owner, copy)).toBe(33);
    });
  });

  describe('orçamento', () => {
    const quote = (a: Agent, item: object, extra: object = {}) => a.post('/api/quotes').set(H).send({ customerId: customer, warehouseId: wh, validDays: 7, ...extra, items: [{ productId: p50, quantity: 1, ...item }] });

    it('vendedor: só preço da tabela; gerente: pode alterar', async () => {
      await quote(seller, { unitPrice: 12 }).expect(400);
      expect((await quote(seller, {}).expect(201)).body.id).toBeTruthy();
      expect((await quote(manager, { unitPrice: 44 }).expect(201)).body.id).toBeTruthy();
    });

    it('vendedor converte em pedido o orçamento do gerente sem perder o preço combinado; editar para outro valor é recusado', async () => {
      const q = (await quote(owner, { unitPrice: 45 }, { salespersonId: sellerSpId }).expect(201)).body.id;
      await seller.put(`/api/quotes/${q}`).set(H).send({ customerId: customer, warehouseId: wh, validDays: 7, salespersonId: sellerSpId, items: [{ productId: p50, quantity: 3, unitPrice: 45 }] }).expect(200);
      await seller.put(`/api/quotes/${q}`).set(H).send({ customerId: customer, warehouseId: wh, validDays: 7, salespersonId: sellerSpId, items: [{ productId: p50, quantity: 3, unitPrice: 9 }] }).expect(400);
      const r = (await seller.post(`/api/quotes/${q}/convert`).set(H).send({ paymentMethod: 'CASH' }).expect(200)).body;
      expect(await unit(owner, r.orderId)).toBe(45);
    });
  });
});
