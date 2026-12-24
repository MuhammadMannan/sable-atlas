import {
  createRootRoute,
  createRoute,
  createRouter,
  lazyRouteComponent,
} from '@tanstack/react-router';
import { DesignRoute } from './routes/DesignRoute';
import { HomeRoute } from './routes/HomeRoute';
import { AppShell } from './shell/AppShell';
import { ErrorScreen, NotFoundScreen } from './shell/screens';

const root = createRootRoute({ component: AppShell, notFoundComponent: NotFoundScreen });

const home = createRoute({
  getParentRoute: () => root,
  path: '/',
  component: HomeRoute,
});

const design = createRoute({
  getParentRoute: () => root,
  path: '/design',
  component: DesignRoute,
});

const rendering = createRoute({
  getParentRoute: () => root,
  path: '/spikes/rendering',
  validateSearch: (search): { autorun?: true } =>
    'autorun' in search ? { autorun: true } : {},
  component: lazyRouteComponent(
    () => import('./spikes/rendering/RenderingSpike'),
    'RenderingSpike',
  ),
});

// Each route gets its own error boundary, so one failing module leaves the shell usable.
export const router = createRouter({
  routeTree: root.addChildren([home, design, rendering]),
  defaultErrorComponent: ErrorScreen,
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
