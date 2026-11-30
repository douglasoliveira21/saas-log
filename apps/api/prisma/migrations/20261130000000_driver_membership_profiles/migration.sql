-- Corrige acessos de motoristas criados pela administração antes da unificação.
-- Mantém intactos os cadastros já existentes e o histórico de rotas.
INSERT INTO drivers (id, tenant_id, user_id, name, active, created_at, updated_at)
SELECT gen_random_uuid(), m.tenant_id, m.user_id, u.name, m.status = 'ACTIVE', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM memberships m
JOIN roles r ON r.id = m.role_id AND r.tenant_id = m.tenant_id
JOIN users u ON u.id = m.user_id
WHERE r.key = 'driver'
ON CONFLICT (tenant_id, user_id) DO NOTHING;
