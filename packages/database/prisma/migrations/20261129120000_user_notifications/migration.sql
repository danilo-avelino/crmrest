-- Notificações pelo WhatsApp passam a ser do login (antes: tenants.settings.adminNotifications, por restaurante).

-- CreateTable
CREATE TABLE "user_notifications" (
    "user_id" UUID NOT NULL,
    "phones" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "misconduct" BOOLEAN NOT NULL DEFAULT true,
    "weekly_report" BOOLEAN NOT NULL DEFAULT true,
    "channel_id" UUID,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_notifications_pkey" PRIMARY KEY ("user_id")
);

-- AddForeignKey
ALTER TABLE "user_notifications" ADD CONSTRAINT "user_notifications_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Cada um grava só a própria linha; lê a própria e a dos colegas dos restaurantes do contexto (os jobs do alerta e do
-- relatório procuram os administradores de um restaurante).
ALTER TABLE user_notifications ENABLE ROW LEVEL SECURITY;
CREATE POLICY own_row ON user_notifications
  USING (user_id = app.current_user_id())
  WITH CHECK (user_id = app.current_user_id());
CREATE POLICY colleague_visibility ON user_notifications FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM tenant_members m
      WHERE m.user_id = user_notifications.user_id AND m.tenant_id = ANY (app.current_tenant_ids())
    )
  );

-- A configuração antiga, por restaurante, sai (os números foram passados à mão para o login escolhido).
UPDATE tenants SET settings = settings - 'adminNotifications' WHERE settings ? 'adminNotifications';
