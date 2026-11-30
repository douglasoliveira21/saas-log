export interface AccessRole { id: string; key: string; name: string; isSystem: boolean; permissions: string[] }
export interface PermissionDescription { code: string; description: string }

const AREAS: Record<string, string> = {
  tenant: 'Propriedade e assinatura', company: 'Cadastro da empresa', warehouse: 'Depósitos',
  users: 'Usuários', roles: 'Perfis de acesso', audit: 'Histórico de alterações',
  products: 'Produtos', suppliers: 'Fornecedores', stock: 'Estoque', customers: 'Clientes',
  sales: 'Vendas', commissions: 'Vendedores e comissões', purchases: 'Compras',
  integrations: 'Lojas e integrações', pricing: 'Preços e margens', fiscal: 'Notas e impostos',
  finance: 'Financeiro', credit: 'Crédito dos clientes', management: 'Metas e orçamento',
  reports: 'Relatórios', logistics: 'Expedição e rastreamento', routes: 'Rotas e motoristas',
  delivery: 'Minhas entregas', notifications: 'Avisos aos clientes', migration: 'Importação do sistema antigo',
};

const SUMMARIES: Record<string, string> = {
  owner: 'Responsável pela empresa no sistema. Reúne os acessos de administração e cuida também da propriedade, assinatura e suporte da conta.',
  admin: 'Administra a operação da empresa: usuários, vendas, compras, estoque, financeiro, notas e integrações. A gestão da propriedade e da assinatura fica com o proprietário.',
  auditor: 'Confere os dados da empresa e o histórico de alterações. Seu trabalho é consultar as informações, sem alterar os cadastros ou realizar operações.',
  buyer: 'Cuida das compras e dos fornecedores. Pode montar ordens de compra e importar os arquivos XML das notas recebidas.',
  shipper: 'Cuida da saída das mercadorias: separação, embalagem, expedição, rastreamento e organização das rotas e dos motoristas.',
  finance: 'Cuida das contas a pagar e a receber, recebimentos, conciliação bancária, crédito dos clientes, metas e relatórios financeiros.',
  fiscal: 'Cuida das notas fiscais e dos impostos: configura os dados fiscais e o certificado, importa notas recebidas e prepara e transmite documentos de saída.',
  commercial_manager: 'Coordena as vendas da equipe, clientes, descontos, preços, comissões e metas comerciais. Consulta os pedidos de todos os vendedores.',
  ops_manager: 'Coordena compras, recebimentos, estoque, depósitos e entregas. Organiza as rotas, aprova compras e ajustes e acompanha a operação.',
  driver: 'Acessa as próprias rotas e confirma as entregas pelo celular com a foto do canhoto. Seu cadastro de motorista fica vinculado ao mesmo usuário.',
  stock_operator: 'Trabalha no estoque: consulta saldos, movimenta mercadorias, recebe compras e separa, embala e expede pedidos.',
  salesperson: 'Cadastra clientes e cria os próprios pedidos de venda. Consulta os produtos, o estoque disponível e as próprias comissões.',
};

// Traduções dos termos técnicos do catálogo para quem usa a tela.
const SIMPLE_DESCRIPTIONS: Record<string, string> = {
  'tenant.manage': 'Administrar a propriedade, a assinatura e o suporte da conta da empresa.',
  'roles.manage': 'Criar e alterar perfis personalizados, definindo os acessos de cada função.',
  'audit.view': 'Ver o histórico que registra quem fez cada alteração no sistema.',
  'stock.move': 'Registrar entradas e saídas de mercadorias, transferências e reservas de estoque.',
  'stock.adjust': 'Corrigir quantidades no estoque e desfazer movimentações.',
  'stock.approve': 'Aprovar contagens de estoque e ajustes nas quantidades.',
  'sales.create': 'Criar, editar, enviar e cancelar pedidos de venda, conforme a situação do pedido.',
  'sales.fulfill': 'Separar produtos, embalar, registrar a saída e confirmar a entrega dos pedidos.',
  'commissions.manage': 'Cadastrar vendedores, definir regras de comissão e gerenciar seus pagamentos.',
  'purchases.receive': 'Registrar a chegada de mercadorias de uma compra e desfazer esse recebimento.',
  'integrations.view': 'Consultar lojas conectadas, tarefas de sincronização, avisos automáticos e histórico das integrações.',
  'integrations.manage': 'Conectar e configurar lojas e outros canais de venda, pausar ou encerrar conexões e repetir sincronizações.',
  'pricing.view': 'Consultar o custo dos produtos, a margem de ganho e a simulação de preços.',
  'fiscal.view': 'Consultar configurações de impostos, notas fiscais e regras tributárias.',
  'fiscal.manage': 'Configurar os impostos e gerenciar o certificado digital usado na emissão de notas.',
  'fiscal.import': 'Importar o arquivo XML de notas recebidas e conferir sua correspondência com as compras.',
  'fiscal.rules': 'Criar e editar regras tributárias em rascunho.',
  'fiscal.emit': 'Preparar e transmitir documentos fiscais de saída para a Secretaria da Fazenda.',
  'finance.view': 'Consultar contas a pagar e a receber, o caixa e o demonstrativo de resultados da empresa.',
  'finance.manage': 'Cadastrar contas e títulos financeiros, registrar pagamentos e recebimentos e desfazer essas baixas.',
  'finance.reconcile': 'Importar extratos e conferir os valores do banco e dos marketplaces com os lançamentos do sistema.',
  'credit.manage': 'Definir o limite de crédito dos clientes para compras a prazo.',
  'management.view': 'Consultar metas, margens de ganho, movimentação dos produtos em estoque e orçamento.',
  'logistics.manage': 'Registrar envios, embalagens e atualizações do rastreamento das entregas.',
  'delivery.perform': 'Ver somente as próprias rotas e confirmar entregas com a foto do canhoto assinado.',
  'migration.manage': 'Conferir e executar a importação de dados do sistema anterior.',
};

export function roleSummary(role: AccessRole): string {
  return role.isSystem ? SUMMARIES[role.key] ?? 'Confira abaixo os acessos liberados para este perfil.' : 'Perfil personalizado pela empresa. Os acessos liberados estão detalhados abaixo.';
}

export function RoleAccess({ role, catalog }: { role: AccessRole; catalog: PermissionDescription[] }) {
  const descriptions = new Map(catalog.map(p => [p.code, p.description]));
  const groups = new Map<string, string[]>();
  for (const code of [...new Set(role.permissions)].sort()) {
    const area = AREAS[code.split('.')[0]] ?? 'Outros acessos';
    let description = SIMPLE_DESCRIPTIONS[code] ?? descriptions.get(code) ?? `Acesso adicional: ${code}`;
    if (code === 'sales.view') description = role.permissions.includes('sales.view_all') ? 'Consultar pedidos de venda.' : 'Consultar somente os próprios pedidos de venda.';
    if (code === 'commissions.view') description = role.permissions.includes('sales.view_all') ? 'Consultar as comissões de todos os vendedores.' : 'Consultar somente as próprias comissões.';
    groups.set(area, [...(groups.get(area) ?? []), description]);
  }
  if (!groups.size) return <p className="muted">Este perfil não tem acessos liberados.</p>;
  return <div className="role-access-groups">{[...groups].map(([area, items]) => <section key={area}>
    <h3>{area}</h3>
    <ul>{items.map(item => <li key={item}>{item}</li>)}</ul>
  </section>)}</div>;
}
