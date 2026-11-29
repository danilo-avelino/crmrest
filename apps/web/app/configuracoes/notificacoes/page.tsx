"use client";

import { NotificationsTab } from "@/components/settings/notifications-tab";
import { SettingsHeader } from "@/components/settings/settings-ui";

export default function NotificationsPage() {
  return (
    <>
      <SettingsHeader title="Notificações" description="Alertas e relatórios que você recebe pelo WhatsApp, de todos os seus restaurantes" />
      <NotificationsTab />
    </>
  );
}
