import { Link, type ErrorComponentProps } from '@tanstack/react-router';

export function NotFoundScreen() {
  return (
    <>
      <h1 className="display text-6xl">Off the map</h1>
      <p className="my-5 text-lg">This page doesn't exist.</p>
      <Link to="/" className="label text-amber underline">
        Go to overview
      </Link>
    </>
  );
}

export function ErrorScreen({ error, reset }: ErrorComponentProps) {
  return (
    <div role="alert">
      <h1 className="display text-6xl">This view stopped</h1>
      <p className="my-5 text-lg">
        {error instanceof Error ? error.message : 'Unknown error.'}
      </p>
      <button
        type="button"
        onClick={reset}
        className="label border-2 border-signal px-4 py-3"
      >
        Try again
      </button>
    </div>
  );
}
