import { Prisma } from '@prisma/client';

/** O acesso e o cadastro operacional pertencem ao mesmo usuário, dentro do tenant. */
export function ensureDriverProfile(tx: Prisma.TransactionClient, tenantId: string, userId: string, name: string, reactivate = false) {
  return tx.driver.upsert({
    where: { tenantId_userId: { tenantId, userId } },
    create: { tenantId, userId, name: name.trim() },
    // Não sobrescreve CPF, telefone, veículo nem uma inativação feita nas rotas.
    update: reactivate ? { active: true } : {},
  });
}
