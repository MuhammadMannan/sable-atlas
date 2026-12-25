import { Link } from '@tanstack/react-router';
import type { ComponentType } from 'react';
import { CampaignsIcon, SettingsIcon } from './icons';

type NavItem = { to: '/' | '/settings'; label: string; icon: ComponentType };

/** A place appears here when it works. There are no placeholders (ADR 0013). */
const places: NavItem[] = [{ to: '/', label: 'Campaigns', icon: CampaignsIcon }];
const app: NavItem[] = [{ to: '/settings', label: 'Settings', icon: SettingsIcon }];

export function Navigation({
  iconsOnly = false,
  onNavigate,
}: {
  iconsOnly?: boolean;
  onNavigate?: () => void;
}) {
  const list = (items: NavItem[]) => (
    <ul className="grid gap-1">
      {items.map((item) => (
        <li key={item.label}>
          <NavLink {...item} iconsOnly={iconsOnly} onNavigate={onNavigate} />
        </li>
      ))}
    </ul>
  );
  return (
    <nav aria-label="Main" className="flex flex-1 flex-col justify-between gap-6">
      {list(places)}
      {list(app)}
    </nav>
  );
}

function NavLink({
  to,
  label,
  icon: Icon,
  iconsOnly,
  onNavigate,
}: NavItem & { iconsOnly: boolean; onNavigate: (() => void) | undefined }) {
  return (
    <Link
      to={to}
      {...(onNavigate && { onClick: onNavigate })}
      aria-label={label}
      className={`label group relative flex min-h-10 items-center gap-3 border-l-4 border-transparent text-quiet hover:bg-raised hover:text-text aria-[current=page]:border-action aria-[current=page]:text-text ${iconsOnly ? 'justify-center pr-1' : 'px-3'}`}
    >
      <Icon />
      {iconsOnly ? (
        <span
          aria-hidden="true"
          className="pointer-events-none invisible absolute top-0 left-full z-20 ml-2 flex min-h-10 items-center border-2 border-outline bg-panel px-3 whitespace-nowrap text-text group-hover:visible group-focus-visible:visible"
        >
          {label}
        </span>
      ) : (
        label
      )}
    </Link>
  );
}
