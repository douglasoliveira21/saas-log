# Operações comerciais solicitadas nos áudios de novembro de 2026

## Publicação

Aplicar as migrações pelo processo normal de deploy (`prisma migrate deploy`) e gerar o Prisma Client. As migrações novas são `20261126010000_payment_due_rules`, `20261130010000_sales_operations` e `20261130020000_credit_ledger_guard`. Nenhum comando de migração desta implementação foi executado no banco de produção.

Clientes já existentes preservam a autorização anterior de compra a prazo. Novos clientes ficam restritos a venda à vista até uma autorização explícita em **Clientes → Crédito → Autorizar venda a prazo**. Alterar o cadastro comum do cliente não permite aprovar crédito. A autorização exige `credit.manage` e é auditada.

## Condições de pagamento

Em **Configurações → Condições de pagamento dos vendedores**, cadastrar nomes e prazos contados a partir da data da venda. Exemplos:

| Condição | Prazos |
| --- | --- |
| Boleto em 7 dias | `7` |
| Boleto em 14 dias | `14` |
| Três parcelas semanais | `7,14,21` |
| Três parcelas a partir de 14 dias | `14,21,28` |

Uma condição pode ficar ativa apenas para a administração, ser liberada aos vendedores, ou ser exclusiva de um cliente. Uma condição exclusiva só aparece para o vendedor no pedido daquele cliente. Uma opção reservada à administração pode ser usada por ela sem liberar o mesmo prazo para toda a equipe.

Assim que houver condições cadastradas na empresa, o vendedor precisa escolher uma delas para vender no boleto. Datas e número de parcelas são calculados no servidor, independentemente dos valores enviados pelo navegador. A disponibilidade é revalidada ao confirmar o rascunho. Mudanças de prazos exigem editar novamente o rascunho. A condição e os prazos efetivamente usados são guardados na venda.

As regras anteriores de dia fixo **do mês** continuam disponíveis, separadas das condições em dias **após a venda**. A condição comercial selecionada tem prioridade sobre a regra mensal. Empresas sem condições comerciais continuam com o fluxo anterior de vencimentos.

## Vendas, documentos e entrega

- O campo **Observações do vendedor / entrega** fica na última etapa do pedido e aparece no detalhe, no pedido impresso e no relatório de vendas.
- **Duplicar pedido** cria um novo rascunho, inclusive a partir de um pedido cancelado. Não copia cobranças, reservas, documentos fiscais ou comprovantes. O pagamento precisa ser escolhido novamente e cadastros/preços são revalidados.
- A lista de vendas permite selecionar até 100 pedidos, inclusive entre páginas, para preparar notas, transmitir notas ou imprimir documentos. Cada venda informa seu próprio resultado e erros.
- A transmissão pede confirmação e usa o ambiente fiscal configurado no estabelecimento. Não modifica regime, CSC, certificado nem regras fiscais e não simula autorização.
- **Imprimir pedido, nota e boletos** permite escolher quais documentos reunir. Notas precisam estar autorizadas. Documentos ausentes aparecem como pendências no pacote. PDFs são processados no próprio navegador; o leitor de PDF só é carregado quando necessário.
- O pedido impresso inclui endereço, contatos do cliente, observações e fotos disponíveis dos produtos.
- O DANFE NFC-e gerado localmente passa a usar A4 por padrão, preservando chave, protocolo e QR Code. A função também mantém a opção de bobina para chamadas específicas. DANFEs fornecidos por um provedor externo mantêm o formato entregue por ele.
- **Comprovantes de entrega**, no detalhe da venda, mostra canhotos e fotos de ocorrência. Os arquivos usam autenticação e o mesmo escopo de acesso da venda.

## Boletos bancários

O serviço bancário existente neste checkout salva configuração e credenciais, mas ainda não implementa a emissão/baixa de cobranças no Sicoob. Contas a receber não são boletos registrados no banco.

Até a integração bancária ser concluída e homologada, o financeiro pode **Anexar boleto do banco** em cada parcela da venda, enviando o PDF emitido pelo banco. Esse arquivo pode ser impresso diretamente ou junto ao pedido. Anexar/remover PDF não registra/cancela a cobrança no banco.

Títulos com um PDF bancário anexado não podem ser abatidos com crédito ou renegociados silenciosamente. É necessário alterar/cancelar a cobrança no banco e remover o arquivo anterior antes da operação no ERP.

## Devoluções e créditos

- Cada devolução de uma venda direta gera crédito pelo valor líquido dos itens devolvidos. O cálculo cumulativo conserva os centavos em devoluções fracionadas.
- Na devolução parcial, o boleto permanece em aberto e o crédito fica disponível no cliente, conforme a solicitação dos áudios.
- Na devolução integral, inclui-se o frete e o saldo disponível de crédito é aplicado às contas a receber em aberto daquela venda.
- Um título integralmente compensado sem dinheiro recebido é cancelado com motivo **Compensado integralmente por crédito de devolução**; a tela identifica a compensação. Não há baixa fictícia de caixa.
- Se a venda já estava paga, o crédito permanece disponível para o cliente. Créditos já utilizados não são criados novamente.
- **Clientes → Crédito** exibe saldo, movimentações e aplicação em uma conta a receber. A aplicação exige permissão financeira, trava o cliente/parcela e impede consumo duplicado concorrente.
- O livro de créditos é imutável para o usuário de banco da aplicação. As operações registram autoria e motivo. Devoluções de marketplaces continuam seguindo o fluxo externo de reembolso; não geram crédito interno duplicado.
- Crédito financeiro não substitui o documento fiscal de devolução.

## Financeiro, catálogo e usuários

- A renegociação permite entrada em valor ou percentual e parcelas sobre o saldo restante. A entrada gera uma conta a receber com vencimento no dia; só é considerada recebida depois da baixa financeira real.
- **Relatórios → Vendas de hoje** seleciona o período do dia. O relatório de vendas inclui cliente, vendedor, endereço, condição de pagamento, valor e observação e exporta para Excel. O período usa o horário de Brasília.
- **Produtos → selecionar → Editar selecionados** altera categoria, preço de varejo, preço de atacado e situação em até 200 produtos. Campos em branco são mantidos; todas as referências são validadas antes da gravação, com auditoria por produto.
- **Usuários → Exportar usuários** gera CSV com nome, e-mail, função e situação. Não exporta senhas. Convites, papéis e bloqueio/desbloqueio permanecem no fluxo existente.
- Criar caixas de e-mail depende do provedor corporativo e não é feito apenas cadastrando um usuário no ERP.
- Não foi contratada nem simulada consulta automática a birôs de crédito. O fluxo implementado é a alternativa solicitada: venda à vista até aprovação manual.

## Validação

Build da API, checagem TypeScript do frontend e 229 testes automatizados de unidades e integração (26 suítes), cobrindo vendas, entrega, financeiro, regras de vencimento e novas operações. Testes realizados exclusivamente em PostgreSQL local na porta 5439, banco `distribuihub_test`.

Teste de navegador com dados fictícios confirmou a apresentação das condições comerciais, edição em massa e observações/comprovantes da venda. O pacote de pedido e PDF de teste foi impresso em duas páginas A4, sem erros JavaScript.
