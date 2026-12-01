import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule, configureApp } from '../src/app.module';

const PASSWORD = 'Senha#Segura123';
const H = { 'x-dh-csrf': '1' };
const run = Date.now().toString(36);

describe('Venda por caixa fechada ou por unidade (preço da caixa ÷ unidades por caixa)', () => {
  let app: INestApplication;
  const agent = () => request.agent(app.getHttpServer());
  type Agent = ReturnType<typeof agent>;
  let owner: Agent; let seller: Agent; let sellerSp: string; let customer: string; let wh: string;
  let box: string; let plain: string; let odd: string;

  const order = (a: Agent, items: object[], extra: object = {}) => a.post('/api/sales/orders').set(H).send({ paymentMethod: 'CASH', customerId: customer, warehouseId: wh, items, ...extra });
  const get = async (a: Agent, id: string) => (await a.get(`/api/sales/orders/${id}`).expect(200)).body;
  const reserved = async (p: string) => ((await owner.get(`/api/stock/balances/${p}`).expect(200)).body as any[])[0]?.reserved ?? 0;

  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication(); configureApp(app); await app.listen(0);
    owner = agent();
    await owner.post('/api/auth/register').set(H).send({ companyName: `Caixas ${run}`, name: 'Dono', email: `pk-${run}@teste.local`, password: PASSWORD }).expect(201);
    const company = await owner.post('/api/companies').set(H).send({ legalName: 'PK LTDA', tradeName: 'PK', taxRegime: 'SIMPLES_NACIONAL' }).expect(201);
    const est = await owner.post('/api/establishments').set(H).send({ companyId: company.body.id, kind: 'MATRIZ', name: 'Matriz', cnpj: '45723174000110', zipCode: '30110-000', city: 'Belo Horizonte', state: 'MG', street: 'Rua A', number: '1', district: 'Centro' }).expect(201);
    wh = (await owner.post('/api/warehouses').set(H).send({ establishmentId: est.body.id, code: 'CD01', name: 'Depósito' }).expect(201)).body.id;
    customer = (await owner.post('/api/customers').set(H).send({ kind: 'PF', name: `Cliente ${run}` }).expect(201)).body.id;
    // caixa com 12 unidades por R$ 120,00 (atacado R$ 96,00); custo da caixa R$ 60,00; preço mínimo da caixa R$ 110,00
    box = (await owner.post('/api/products').set(H).send({ sku: `CX-${run}`, name: 'Biscoito (caixa c/ 12)', saleUnit: 'CX', unitsPerBox: 12, suggestedPrice: 120, wholesalePrice: 96, costPrice: 60, minPrice: 110 }).expect(201)).body.id;
    plain = (await owner.post('/api/products').set(H).send({ sku: `UN-${run}`, name: 'Parafuso', suggestedPrice: 5, costPrice: 1 }).expect(201)).body.id;
    // caixa de R$ 100,00 com 12 unidades: a unidade (8,33) não fecha a caixa em centavos
    odd = (await owner.post('/api/products').set(H).send({ sku: `OD-${run}`, name: 'Suco (caixa c/ 12)', saleUnit: 'CX', unitsPerBox: 12, suggestedPrice: 100, costPrice: 50 }).expect(201)).body.id;
    for (const p of [box, plain, odd]) await owner.post('/api/stock/movements').set(H).send({ productId: p, warehouseId: wh, type: 'PURCHASE_ENTRY', quantity: 1000 }).expect(201);
    const roles = Object.fromEntries((await owner.get('/api/roles').expect(200)).body.map((x: any) => [x.key, x.id]));
    const email = `pks-${run}@teste.local`;
    const u = await owner.post('/api/users').set(H).send({ name: 'Vendedor', email, password: PASSWORD, roleId: roles.salesperson }).expect(201);
    seller = agent(); await seller.post('/api/auth/login').set(H).send({ email, password: PASSWORD }).expect(200);
    sellerSp = (await owner.post('/api/salespeople').set(H).send({ name: 'Vendedor', userId: u.body.userId }).expect(201)).body.id;
  });
  afterAll(async () => { await app.close(); });

  describe('cadastro do produto', () => {
    it('guarda as unidades por caixa; sai da caixa limpa o valor; valida o mínimo', async () => {
      const p = (await owner.get(`/api/products/${box}`).expect(200)).body;
      expect(p).toMatchObject({ saleUnit: 'CX', unitsPerBox: 12 });
      await owner.patch(`/api/products/${box}`).set(H).send({ unitsPerBox: 1 }).expect(400);
      const t = (await owner.post('/api/products').set(H).send({ sku: `T-${run}`, name: 'Troca de unidade', saleUnit: 'CX', unitsPerBox: 6, suggestedPrice: 60 }).expect(201)).body.id;
      await owner.patch(`/api/products/${t}`).set(H).send({ saleUnit: 'UN' }).expect(200);
      expect((await owner.get(`/api/products/${t}`).expect(200)).body.unitsPerBox).toBeNull();
      const list = (await owner.get('/api/products?limit=50').expect(200)).body.items as any[];
      expect(list.find((x) => x.id === box)).toMatchObject({ saleUnit: 'CX', unitsPerBox: 12 });
    });
  });

  describe('venda', () => {
    it('caixa fechada: quantidade em unidades (caixas × 12), preço da caixa, total exato', async () => {
      const id = (await order(seller, [{ productId: box, quantity: 2, sellMode: 'PACK' }]).expect(201)).body.id;
      const d = await get(seller, id);
      expect(d.items[0]).toMatchObject({ quantity: 24, sellMode: 'PACK', packSize: 12, unitPrice: '10', packPrice: '120', total: '240' });
      expect(d).toMatchObject({ subtotal: '240', total: '240' });
    });

    it('unidade solta: preço da unidade (caixa ÷ 12)', async () => {
      const id = (await order(seller, [{ productId: box, quantity: 5 }]).expect(201)).body.id;
      const it = (await get(seller, id)).items[0];
      expect(it).toMatchObject({ quantity: 5, sellMode: 'UNIT', unitPrice: '10', total: '50' });
      expect(it.packSize).toBeNull();
    });

    it('a caixa fecha no centavo mesmo quando a unidade tem dízima (R$ 100 ÷ 12 = 8,33)', async () => {
      const a = await get(seller, (await order(seller, [{ productId: odd, quantity: 1, sellMode: 'PACK' }]).expect(201)).body.id);
      expect(a.items[0]).toMatchObject({ quantity: 12, unitPrice: '8.33', total: '100' });
      const b = await get(seller, (await order(seller, [{ productId: odd, quantity: 12 }]).expect(201)).body.id);
      expect(b.items[0]).toMatchObject({ quantity: 12, unitPrice: '8.33', total: '99.96' });
    });

    it('desconto na caixa fechada incide sobre o preço da caixa', async () => {
      const d = await get(seller, (await order(seller, [{ productId: box, quantity: 2, sellMode: 'PACK', discountPct: 10 }]).expect(201)).body.id);
      expect(d.items[0]).toMatchObject({ quantity: 24, total: '216' });
    });

    it('atacado: caixa a R$ 96,00 e unidade a R$ 8,00', async () => {
      const a = await get(seller, (await order(seller, [{ productId: box, quantity: 1, sellMode: 'PACK' }], { priceTable: 'WHOLESALE' }).expect(201)).body.id);
      expect(a.items[0]).toMatchObject({ packPrice: '96', unitPrice: '8', total: '96' });
      const b = await get(seller, (await order(seller, [{ productId: box, quantity: 3 }], { priceTable: 'WHOLESALE' }).expect(201)).body.id);
      expect(b.items[0]).toMatchObject({ unitPrice: '8', total: '24' });
    });

    it('produto que não é vendido por caixa recusa "caixa fechada"', async () => {
      const r = await order(seller, [{ productId: plain, quantity: 1, sellMode: 'PACK' }]).expect(400);
      expect(r.body.message).toMatch(/não é vendido por caixa/);
    });
  });

  describe('preço travado vale para caixa e para unidade', () => {
    it('vendedor: preço da caixa só na caixa, preço da unidade só na unidade', async () => {
      await order(seller, [{ productId: box, quantity: 1, sellMode: 'PACK', unitPrice: 120 }]).expect(201);
      await order(seller, [{ productId: box, quantity: 1, unitPrice: 10 }]).expect(201);
      const a = await order(seller, [{ productId: box, quantity: 1, sellMode: 'PACK', unitPrice: 100 }]).expect(400);
      expect(a.body.message).toMatch(/\(caixa\).*R\$ 120,00/);
      await order(seller, [{ productId: box, quantity: 1, unitPrice: 120 }]).expect(400); // preço da caixa digitado como unidade
    });

    it('gerente pode dar outro preço para a caixa', async () => {
      const id = (await order(owner, [{ productId: box, quantity: 1, sellMode: 'PACK', unitPrice: 111 }], { salespersonId: sellerSp }).expect(201)).body.id;
      expect((await get(owner, id)).items[0]).toMatchObject({ packPrice: '111', total: '111' });
    });
  });

  describe('estoque, mínimo, cópia e orçamento', () => {
    it('confirmar reserva as UNIDADES (2 caixas = 24 un) e o custo por unidade é o da caixa ÷ 12', async () => {
      const before = await reserved(box);
      const id = (await order(seller, [{ productId: box, quantity: 2, sellMode: 'PACK' }]).expect(201)).body.id;
      await seller.post(`/api/sales/orders/${id}/submit`).set(H).expect(200);
      expect(await reserved(box)).toBe(before + 24);
      expect(Number((await get(owner, id)).items[0].costSnapshot)).toBe(5);
    });

    it('preço mínimo é o da caixa: desconto que deixa a caixa abaixo de R$ 110 pede aprovação', async () => {
      const ok = (await order(seller, [{ productId: box, quantity: 1, sellMode: 'PACK', discountPct: 5 }]).expect(201)).body.id; // 114
      expect((await seller.post(`/api/sales/orders/${ok}/submit`).set(H).expect(200)).body.status).toBe('CONFIRMED');
      const low = (await order(seller, [{ productId: box, quantity: 1, sellMode: 'PACK', discountPct: 9 }]).expect(201)).body.id; // 109,20
      const r = (await seller.post(`/api/sales/orders/${low}/submit`).set(H).expect(200)).body;
      expect(r.status).toBe('PENDING_APPROVAL'); expect(JSON.stringify(r.reasons)).toMatch(/abaixo do mínimo|desconto/);
    });

    it('editar o rascunho e duplicar mantêm "caixa fechada"', async () => {
      const id = (await order(seller, [{ productId: box, quantity: 2, sellMode: 'PACK' }]).expect(201)).body.id;
      await seller.put(`/api/sales/orders/${id}`).set(H).send({ paymentMethod: 'CASH', customerId: customer, warehouseId: wh, items: [{ productId: box, quantity: 3, sellMode: 'PACK' }] }).expect(200);
      expect((await get(seller, id)).items[0]).toMatchObject({ quantity: 36, sellMode: 'PACK', packSize: 12 });
      const copy = (await seller.post(`/api/sales/orders/${id}/duplicate`).set(H).expect(201)).body.id;
      expect((await get(seller, copy)).items[0]).toMatchObject({ quantity: 36, sellMode: 'PACK', packSize: 12, packPrice: '120', total: '360' });
    });

    it('orçamento por caixa vira pedido por caixa', async () => {
      const q = (await seller.post('/api/quotes').set(H).send({ customerId: customer, warehouseId: wh, validDays: 7, items: [{ productId: box, quantity: 2, sellMode: 'PACK' }] }).expect(201)).body;
      const qd = (await seller.get(`/api/quotes/${q.id}`).expect(200)).body;
      expect(qd.items[0]).toMatchObject({ quantity: 24, sellMode: 'PACK', packSize: 12, packPrice: '120', total: '240' });
      const r = (await seller.post(`/api/quotes/${q.id}/convert`).set(H).send({ paymentMethod: 'CASH' }).expect(200)).body;
      expect((await get(owner, r.orderId)).items[0]).toMatchObject({ quantity: 24, sellMode: 'PACK', total: '240' });
    });
  });
});
