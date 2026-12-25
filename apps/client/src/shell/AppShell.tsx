import { PRODUCT } from '@sable/core';
import { IconButton } from '@sable/ui';
import { Outlet, useChildMatches, useRouter } from '@tanstack/react-router';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { rememberSidebar, sidebarStartsCollapsed } from '../device';
import { CloseIcon, CollapseIcon, ExpandIcon, MenuIcon } from './icons';
import { Navigation } from './Navigation';

/** Layout widths from ADR 0013. In `em`, so that larger text gets the narrower layout. */
const hasSidebar = matchMedia('(min-width: 45em)');
const hasFullSidebar = matchMedia('(min-width: 68.75em)');

function useMatches(query: MediaQueryList) {
  return useSyncExternalStore(
    (changed) => {
      query.addEventListener('change', changed);
      return () => {
        query.removeEventListener('change', changed);
      };
    },
    () => query.matches,
  );
}

/** Starts the new page at its title, for people who don't use a mouse. */
function useFocusAfterNavigation() {
  const router = useRouter();
  useEffect(
    () =>
      router.subscribe('onRendered', ({ fromLocation, pathChanged }) => {
        if (!fromLocation || !pathChanged) return;
        // The router sets the scroll position.
        document.querySelector<HTMLElement>('#main h1')?.focus({ preventScroll: true });
      }),
    [router],
  );
}

const scrollKeys = new Set([
  ' ',
  'PageDown',
  'PageUp',
  'Home',
  'End',
  'ArrowDown',
  'ArrowUp',
]);

/** Before anything has focus, the scrolling keys should move the content. */
function useScrollKeys() {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (document.activeElement !== document.body || !scrollKeys.has(event.key)) return;
      document.getElementById('main')?.focus({ preventScroll: true });
    };
    addEventListener('keydown', onKey);
    return () => {
      removeEventListener('keydown', onKey);
    };
  }, []);
}

export function AppShell() {
  const sidebar = useMatches(hasSidebar);
  const page = useChildMatches({ select: (matches) => matches.at(-1)?.pathname });
  useFocusAfterNavigation();
  useScrollKeys();
  return (
    // Only the content scrolls, so the navigation stays in reach. It also keeps macOS
    // from showing the page through the window's title bar.
    <div className={`flex h-dvh overflow-hidden ${sidebar ? '' : 'flex-col'}`}>
      <a
        href="#main"
        className="label sr-only bg-action text-on-action focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-30 focus:p-3"
      >
        Skip to content
      </a>
      {sidebar ? <Sidebar /> : <TopBar />}
      {/* A new element for each page. Browsers keep a smooth scroll going on the old one,
          which would move the next page away from its top. */}
      <main
        key={page}
        id="main"
        tabIndex={-1}
        className="min-h-0 min-w-0 flex-1 overflow-y-auto p-5 outline-none sm:p-8 lg:p-10"
      >
        <div className="mx-auto max-w-[75rem]">
          <Outlet />
        </div>
      </main>
    </div>
  );
}

function Sidebar() {
  const canExpand = useMatches(hasFullSidebar);
  const [collapsed, setCollapsed] = useState(sidebarStartsCollapsed);
  const iconsOnly = collapsed || !canExpand;
  return (
    <header
      className={`flex shrink-0 flex-col gap-6 border-r-2 border-rule bg-panel py-5 ${iconsOnly ? 'w-16 px-1.5' : 'w-60 overflow-y-auto px-3'}`}
    >
      {iconsOnly ? (
        <p className="display text-center text-heading">
          <span className="sr-only">{PRODUCT.name}</span>
          <span aria-hidden="true">
            S<span className="text-action">A</span>
          </span>
        </p>
      ) : (
        <p className="display px-3 text-title">
          Sable <span className="block text-action">Atlas</span>
        </p>
      )}
      <Navigation iconsOnly={iconsOnly} />
      {canExpand && (
        <div className={iconsOnly ? 'mx-auto' : 'ml-1'}>
          <IconButton
            label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-expanded={!collapsed}
            onClick={() => {
              setCollapsed(!collapsed);
              rememberSidebar(!collapsed);
            }}
          >
            {collapsed ? <ExpandIcon /> : <CollapseIcon />}
          </IconButton>
        </div>
      )}
    </header>
  );
}

function TopBar() {
  const opener = useRef<HTMLButtonElement>(null);
  const drawer = useRef<HTMLDialogElement>(null);
  const close = () => drawer.current?.close();
  return (
    <header className="flex h-14 shrink-0 items-center gap-2 border-b-2 border-rule bg-panel px-2">
      <IconButton
        ref={opener}
        label="Open menu"
        aria-haspopup="dialog"
        onClick={() => {
          // Safari doesn't focus a clicked button, so closing would lose the place.
          opener.current?.focus();
          drawer.current?.showModal();
        }}
      >
        <MenuIcon />
      </IconButton>
      <p className="display text-heading">
        Sable <span className="text-action">Atlas</span>
      </p>
      {/* The dialog keeps focus inside, closes on Escape and gives focus back. */}
      <dialog
        ref={drawer}
        aria-label="Menu"
        onClick={(event) => {
          // Only the area outside the content belongs to the dialog itself.
          if (event.target === event.currentTarget) close();
        }}
        className="m-0 h-dvh max-h-none w-72 max-w-[85vw] border-r-2 border-rule bg-panel text-text backdrop:bg-page/70"
      >
        <div className="flex min-h-full flex-col gap-4 p-3">
          <IconButton label="Close menu" onClick={close}>
            <CloseIcon />
          </IconButton>
          <Navigation onNavigate={close} />
        </div>
      </dialog>
    </header>
  );
}
