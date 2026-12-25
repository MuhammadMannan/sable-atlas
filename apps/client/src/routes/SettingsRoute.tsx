import { PRODUCT, type PlatformInfo } from '@sable/core';
import { ChoiceGroup, Notice, Panel } from '@sable/ui';
import { Link } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { chooseTheme, currentTheme, type Theme } from '../device';
import { platform } from '../platform';
import { PageTitle } from '../shell/PageTitle';

const themeChoices = [
  { value: 'dark', label: 'Dark' },
  { value: 'light', label: 'Light' },
  { value: 'system', label: 'Match this device' },
] as const;

export function SettingsRoute() {
  return (
    <>
      <PageTitle>Settings</PageTitle>
      <div className="mt-8 grid max-w-2xl gap-6">
        <Appearance />
        <About />
        <Panel title="For developers">
          <ul className="grid gap-2">
            <li>
              <Link to="/design" className="text-action underline">
                Design system
              </Link>
            </li>
            <li>
              <Link to="/spikes/rendering" className="text-action underline">
                Rendering check
              </Link>
            </li>
          </ul>
        </Panel>
      </div>
    </>
  );
}

function Appearance() {
  const [theme, setTheme] = useState<Theme>(currentTheme);
  const [saved, setSaved] = useState(true);
  return (
    <Panel title="Appearance">
      <div className="grid gap-4">
        <ChoiceGroup
          legend="Theme"
          choices={themeChoices}
          value={theme}
          onChange={(next) => {
            setTheme(next);
            setSaved(chooseTheme(next));
          }}
        />
        {!saved && (
          <Notice tone="error">
            This browser blocks storage, so the theme will reset when you close the app.
          </Notice>
        )}
      </div>
    </Panel>
  );
}

const systems: Record<string, string> = {
  macos: 'macOS',
  windows: 'Windows',
  linux: 'Linux',
};

function describe(info: PlatformInfo): string {
  if (info.kind === 'web') return 'Web app';
  const system = systems[info.os];
  return `${system ? `${system} app` : 'Desktop app'}, version ${info.version}`;
}

function About() {
  const [app, setApp] = useState('');
  useEffect(() => {
    let active = true;
    const show = (text: string) => {
      if (active) setApp(text);
    };
    platform.info().then(
      (info) => {
        show(describe(info));
      },
      () => {
        show('Unknown');
      },
    );
    return () => {
      active = false;
    };
  }, []);
  return (
    <Panel title="About">
      <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2">
        <dt className="text-quiet">App</dt>
        <dd data-testid="platform">{app}</dd>
        <dt className="text-quiet">License</dt>
        <dd>{PRODUCT.license}</dd>
        <dt className="text-quiet">Source</dt>
        <dd>
          <a
            href={PRODUCT.sourceUrl}
            target="_blank"
            rel="noreferrer"
            className="text-action underline"
          >
            Source code on GitHub
          </a>
        </dd>
      </dl>
    </Panel>
  );
}
