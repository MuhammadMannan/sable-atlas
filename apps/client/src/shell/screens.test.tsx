import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

// jsdom has no layout, so it has no media queries either.
vi.stubGlobal('matchMedia', () => ({
  matches: true,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
}));
const { AppShell } = await import('./AppShell');
const { ErrorScreen } = await import('./screens');

it('keeps navigation available when a view crashes', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const root = createRootRoute({ component: AppShell });
  const broken = createRoute({
    getParentRoute: () => root,
    path: '/',
    component: () => {
      throw new Error('Renderer exploded');
    },
  });
  const router = createRouter({
    routeTree: root.addChildren([broken]),
    history: createMemoryHistory(),
    defaultErrorComponent: ErrorScreen,
  });
  render(<RouterProvider router={router as never} />);

  expect((await screen.findByRole('alert')).textContent).toContain('Renderer exploded');
  expect(screen.getByRole('navigation', { name: 'Main' })).toBeTruthy();
});
