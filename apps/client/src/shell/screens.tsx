import { Button } from '@sable/ui';
import { Link, type ErrorComponentProps } from '@tanstack/react-router';
import { PageTitle } from './PageTitle';

export function NotFoundScreen() {
  return (
    <>
      <PageTitle>Off the map</PageTitle>
      <p className="my-5">This page doesn't exist.</p>
      <Link to="/" className="text-action underline">
        Go to campaigns
      </Link>
    </>
  );
}

export function ErrorScreen({ error, reset }: ErrorComponentProps) {
  return (
    <div role="alert">
      <PageTitle>This view stopped</PageTitle>
      <p className="my-5 max-w-prose break-words">
        {error instanceof Error ? error.message : 'Unknown error.'}
      </p>
      <Button variant="primary" onClick={reset}>
        Try again
      </Button>
    </div>
  );
}
