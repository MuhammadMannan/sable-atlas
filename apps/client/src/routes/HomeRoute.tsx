import { Badge, Panel } from '@sable/ui';

export function HomeRoute() {
  return (
    <div className="max-w-5xl">
      <h1 className="display text-6xl md:text-8xl">
        Your campaign.
        <br />
        Your data.
        <br />
        Your rules.
      </h1>
      <div className="halftone my-8 h-14" aria-hidden="true" />
      <div className="grid gap-5 lg:grid-cols-[3fr_2fr]">
        <Panel title="Foundation build">
          <p className="max-w-prose text-lg leading-relaxed">
            This build proves the shared app runs in a browser and on the desktop. It
            doesn't store campaigns yet. The campaign wiki, notes and backups come next.
          </p>
        </Panel>
        <Panel title="Offline first">
          <p className="mb-4 leading-relaxed">
            Nothing here needs an account, a server or an AI provider.
          </p>
          <Badge tone="teal">Runs locally</Badge>
        </Panel>
      </div>
    </div>
  );
}
