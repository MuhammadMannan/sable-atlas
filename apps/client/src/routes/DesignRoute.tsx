import { Badge, Panel } from '@sable/ui';

const swatches = [
  ['Base', 'bg-base'],
  ['Surface', 'bg-surface'],
  ['Raised', 'bg-raised'],
  ['Text', 'bg-text'],
  ['Muted', 'bg-muted'],
  ['Signal', 'bg-signal'],
  ['Amber', 'bg-amber'],
  ['Teal', 'bg-teal'],
] as const;

export function DesignRoute() {
  return (
    <div className="grid max-w-5xl gap-5">
      <h1 className="display text-6xl">Design system</h1>
      <Panel title="Color">
        <ul className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {swatches.map(([name, color]) => (
            <li key={name}>
              <div className={`h-16 border border-outline ${color}`} />
              <span className="label">{name}</span>
            </li>
          ))}
        </ul>
      </Panel>
      <Panel title="Type">
        <p className="display text-5xl">The bridge is out</p>
        <p className="my-4 max-w-prose text-lg leading-relaxed">
          Source Serif 4 carries long reading: journals, codex entries and session notes.
        </p>
        <p className="font-mono">2d6 + 3 = 11</p>
      </Panel>
      <Panel title="Audience badges">
        <div className="flex flex-wrap gap-3">
          <Badge>Public</Badge>
          <Badge tone="teal">Party</Badge>
          <Badge tone="amber">DM only</Badge>
          <Badge tone="signal">Active turn</Badge>
        </div>
      </Panel>
    </div>
  );
}
