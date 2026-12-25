import { Badge, Panel } from '@sable/ui';

const colors = [
  ['Page', 'bg-page'],
  ['Panel', 'bg-panel'],
  ['Raised', 'bg-raised'],
  ['Text', 'bg-text'],
  ['Quiet', 'bg-quiet'],
  ['Outline', 'bg-outline'],
  ['Action', 'bg-action'],
  ['Shared', 'bg-shared'],
  ['Danger', 'bg-danger'],
] as const;

export function DesignRoute() {
  return (
    <>
      <h1 className="display text-display">Design system</h1>
      <p className="mt-4 mb-8 max-w-prose text-quiet">
        A preview of the colors and type that every screen is built from. Dark is the
        default theme.
      </p>
      <div className="grid gap-6 xl:grid-cols-2">
        <Theme name="dark" title="Dark" />
        <Theme name="light" title="Light" />
      </div>
    </>
  );
}

function Theme({ name, title }: { name: 'dark' | 'light'; title: string }) {
  return (
    <article
      data-theme={name}
      aria-label={`${title} theme`}
      className="grid min-w-0 content-start gap-6 border-2 border-rule p-6"
    >
      <p className="display text-title">{title}</p>

      <Panel title="Color">
        <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          {colors.map(([role, color]) => (
            <li key={role}>
              <div className={`h-14 border border-outline ${color}`} />
              <span className="label">{role}</span>
            </li>
          ))}
        </ul>
      </Panel>

      <Panel title="Type">
        <p className="display text-display">The bridge is out</p>
        <p className="mt-4">Archivo is for the interface.</p>
        <p className="text-quiet">Quiet text is for details that can wait.</p>
        <p className="my-4 max-w-prose font-reading text-reading">
          Source Serif carries long reading: journals, codex entries and session notes.
        </p>
        <p className="font-mono">2d6 + 3 = 11</p>
      </Panel>

      <Panel title="Meaning">
        <ul className="grid gap-3">
          <li className="flex flex-wrap items-center gap-3">
            <span className="label inline-block bg-action px-4 py-2 text-on-action">
              Action
            </span>
            Act here, or you are here
          </li>
          <li className="flex flex-wrap items-center gap-3">
            <span className="label inline-block bg-danger px-4 py-2 text-on-danger">
              Danger
            </span>
            <span className="text-danger-text">Something can be lost</span>
          </li>
        </ul>
      </Panel>

      <Panel title="Audience labels">
        <div className="flex flex-wrap gap-3">
          <Badge tone="private">DM only</Badge>
          <Badge tone="shared">Party</Badge>
          <Badge>Public</Badge>
        </div>
      </Panel>
    </article>
  );
}
