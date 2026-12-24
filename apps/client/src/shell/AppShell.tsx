import { PRODUCT, type PlatformInfo } from '@sable/core';
import { Link, Outlet } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { platform } from '../platform';

const links = [
  { to: '/', label: 'Overview' },
  { to: '/design', label: 'Design system' },
  { to: '/spikes/rendering', label: 'Rendering check' },
] as const;

function describe(info: PlatformInfo) {
  return info.kind === 'web' ? 'Web' : `Desktop, ${info.os} ${info.arch}`;
}

function usePlatformLabel() {
  const [label, setLabel] = useState('Detecting platform');
  useEffect(() => {
    let active = true;
    platform.info().then(
      (info) => {
        if (active) setLabel(describe(info));
      },
      () => {
        if (active) setLabel('Platform unknown');
      },
    );
    return () => {
      active = false;
    };
  }, []);
  return label;
}

export function AppShell() {
  const platformLabel = usePlatformLabel();
  return (
    <div className="flex min-h-dvh flex-col md:flex-row">
      <a
        href="#main"
        className="label sr-only bg-amber text-base focus:not-sr-only focus:absolute focus:z-10 focus:p-3"
      >
        Skip to content
      </a>
      <header className="flex shrink-0 flex-col gap-4 border-b-2 border-rule bg-surface p-5 md:w-60 md:border-r-2 md:border-b-0">
        <p className="display text-4xl md:text-5xl">
          Sable
          <span className="block text-signal">Atlas</span>
        </p>
        <nav aria-label="Main">
          <ul className="flex flex-wrap gap-1 md:flex-col">
            {links.map(({ to, label }) => (
              <li key={to}>
                <Link
                  to={to}
                  className="label block border-b-2 border-transparent px-3 py-2.5 text-muted hover:text-text aria-[current=page]:border-signal aria-[current=page]:text-text"
                >
                  {label}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
        <footer className="label flex flex-wrap gap-x-4 gap-y-1 text-muted md:mt-auto md:flex-col">
          <span data-testid="platform">{platformLabel}</span>
          <a
            className="underline"
            href={PRODUCT.sourceUrl}
            target="_blank"
            rel="noreferrer"
          >
            Source code
          </a>
          <span>{PRODUCT.license}</span>
        </footer>
      </header>
      <main id="main" tabIndex={-1} className="min-w-0 flex-1 p-5 outline-none md:p-10">
        <Outlet />
      </main>
    </div>
  );
}
