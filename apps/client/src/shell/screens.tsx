import { Link, type ErrorComponentProps } from '@tanstack/react-router';

export function NotFoundScreen() {
  return (
    <>
      <h1 className="display text-display">Off the map</h1>
      <p className="my-5 font-reading text-reading">This page doesn't exist.</p>
      <Link to="/" className="label text-action underline">
        Go to overview
      </Link>
    </>
  );
}

export function ErrorScreen({ error, reset }: ErrorComponentProps) {
  return (
    <div role="alert">
      <h1 className="display text-display">This view stopped</h1>
      <p className="my-5 font-reading text-reading">
        {error instanceof Error ? error.message : 'Unknown error.'}
      </p>
      <button
        type="button"
        onClick={reset}
        className="label border-2 border-action px-4 py-3"
      >
        Try again
      </button>
    </div>
  );
}
