import { PRODUCT } from '@sable/core';
import { useEffect } from 'react';

/**
 * Every page's heading. It also names the window, and AppShell moves focus here after
 * navigation, so a keyboard or screen reader starts at the new page.
 */
export function PageTitle({ children }: { children: string }) {
  useEffect(() => {
    document.title = `${children} · ${PRODUCT.name}`;
  }, [children]);
  return (
    <h1 tabIndex={-1} className="display text-title outline-none sm:text-display">
      {children}
    </h1>
  );
}
