import {
  Badge,
  Button,
  ChoiceGroup,
  EmptyState,
  Menu,
  Notice,
  Panel,
  TextField,
} from '@sable/ui';
import { useState } from 'react';
import { PageTitle } from '../shell/PageTitle';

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
      <PageTitle>Design system</PageTitle>
      <p className="mt-4 mb-8 max-w-prose text-quiet">
        A preview of the colors, type and controls that every screen is built from.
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
    // The panel titles name their theme, so that no two sections share a name.
    <article
      data-theme={name}
      aria-label={`${title} theme`}
      className="grid min-w-0 content-start gap-6 border-2 border-rule p-6"
    >
      <p className="display text-title">{title}</p>

      <Panel title={`${title} colors`}>
        <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          {colors.map(([role, color]) => (
            <li key={role}>
              <div className={`h-14 border border-outline ${color}`} />
              <span className="label">{role}</span>
            </li>
          ))}
        </ul>
      </Panel>

      <Panel title={`${title} type`}>
        <p className="display text-display">The bridge is out</p>
        <p className="mt-4">Archivo is for the interface.</p>
        <p className="text-quiet">Quiet text is for details that can wait.</p>
        <p className="my-4 max-w-prose font-reading text-reading">
          Source Serif carries long reading: journals, codex entries and session notes.
        </p>
        <p className="font-mono">2d6 + 3 = 11</p>
      </Panel>

      <Panel title={`${title} meanings`}>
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

      <Controls theme={title} />

      <Panel title={`${title} audience labels`}>
        <div className="flex flex-wrap gap-3">
          <Badge tone="private">DM only</Badge>
          <Badge tone="shared">Party</Badge>
          <Badge>Public</Badge>
        </div>
      </Panel>
    </article>
  );
}

function Controls({ theme }: { theme: string }) {
  const [size, setSize] = useState<'small' | 'large'>('small');
  const [last, setLast] = useState('Nothing chosen');
  return (
    <Panel title={`${theme} controls`}>
      <div className="grid gap-6">
        <div className="flex flex-wrap items-start gap-3">
          <Button variant="primary">Primary</Button>
          <Button>Secondary</Button>
          <Button busy busyLabel="Working…">
            Busy
          </Button>
          <Button disabledReason="It says why.">Disabled</Button>
        </div>
        <TextField label="Text field" hint="A hint stays visible." />
        <TextField label="Text field with an error" error="Say what to fix." />
        <ChoiceGroup
          legend="Choice"
          value={size}
          onChange={setSize}
          choices={[
            { value: 'small', label: 'Small' },
            { value: 'large', label: 'Large', hint: 'A hint can explain a choice.' },
          ]}
        />
        <div className="flex flex-wrap items-center gap-3">
          <Menu
            label="Menu"
            items={['First', 'Second', 'Third'].map((label) => ({
              label,
              onSelect: () => {
                setLast(`${label} chosen`);
              },
            }))}
          />
          <span role="status" className="text-quiet">
            {last}
          </span>
        </div>
        <Notice>A notice explains something about the page.</Notice>
        <Notice tone="error">An error says what went wrong.</Notice>
        <EmptyState title="Empty state">It says what belongs here.</EmptyState>
      </div>
    </Panel>
  );
}
