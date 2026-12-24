import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { AppShell } from './AppShell';
import { ErrorScreen } from './screens';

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
