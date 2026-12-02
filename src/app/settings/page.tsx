import { AgentPanel } from '@/components/settings/AgentPanel';
import { ApiConnectionPanel } from '@/components/settings/ApiConnectionPanel';
import { DemoToggle } from '@/components/settings/DemoToggle';
import { LogRootsForm } from '@/components/settings/LogRootsForm';
import { QuotaForm } from '@/components/settings/QuotaForm';
import { SyncControls } from '@/components/settings/SyncControls';
import { requirePageContext } from '@/server/auth/page';
import { getSettings } from '@/server/usage/settings';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export default async function SettingsPage() {
  const settings = await getSettings(await requirePageContext());
  return (
    <div className="space-y-6">
      <h1 className="text-xl font-semibold">설정</h1>
      <div className="grid gap-4 md:grid-cols-2">
        <DemoToggle demoEnabled={settings.demoEnabled} />
        <SyncControls
          sourceStatuses={settings.sourceStatuses}
          demoEnabled={settings.demoEnabled}
          deploymentMode={settings.deploymentMode}
        />
      </div>
      <ApiConnectionPanel
        officialConfigured={settings.officialConfigured}
        sourceStatuses={settings.sourceStatuses}
        probeStatuses={settings.probeStatuses}
        demoEnabled={settings.demoEnabled}
        deploymentMode={settings.deploymentMode}
      />
      {settings.localRoots ? (
        <LogRootsForm localRoots={settings.localRoots} />
      ) : (
        <AgentPanel agent={settings.agent} sourceStatuses={settings.sourceStatuses} />
      )}
      <QuotaForm quotas={settings.quotas} demoEnabled={settings.demoEnabled} />
    </div>
  );
}
