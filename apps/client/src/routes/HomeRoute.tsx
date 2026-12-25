import { Badge, Panel } from '@sable/ui';

export function HomeRoute() {
  return (
    <div className="max-w-5xl">
      <h1 className="display text-display">
        Your campaign.
        <br />
        Your data.
        <br />
        Your rules.
      </h1>
      <div className="mt-8 grid gap-6 lg:grid-cols-[3fr_2fr]">
        <Panel title="Foundation build">
          <p className="max-w-prose font-reading text-reading">
            This build proves the shared app runs in a browser and on the desktop. It
            doesn't store campaigns yet. The campaign wiki, notes and backups come next.
          </p>
        </Panel>
        <Panel title="Offline first">
          <p className="mb-4 font-reading text-reading">
            Nothing here needs an account, a server or an AI provider.
          </p>
          <Badge tone="neutral">Runs locally</Badge>
        </Panel>
      </div>
    </div>
  );
}
