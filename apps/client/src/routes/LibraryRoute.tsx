import { EmptyState } from '@sable/ui';
import { PageTitle } from '../shell/PageTitle';

export function LibraryRoute() {
  return (
    <>
      <PageTitle>Campaigns</PageTitle>
      <div className="mt-8">
        <EmptyState title="No campaigns yet">
          <p>
            This is an early development build, and it can't create or store campaigns
            yet. When it can, yours will be listed here.
          </p>
        </EmptyState>
      </div>
    </>
  );
}
