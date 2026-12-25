import type { ReactNode } from 'react';

function icon(paths: ReactNode) {
  return function Icon() {
    return (
      <svg
        viewBox="0 0 20 20"
        aria-hidden="true"
        className="size-5 shrink-0 fill-none stroke-current stroke-2"
      >
        {paths}
      </svg>
    );
  };
}

export const CampaignsIcon = icon(
  <path d="M3 4l5-1.5L12 4l5-1.5V16l-5 1.5L8 16l-5 1.5zM8 2.5V16M12 4v13.5" />,
);
export const SettingsIcon = icon(
  <path d="M2 5h8M14 5h4M2 15h4M10 15h8M12 2.5v5M8 12.5v5" />,
);
export const MenuIcon = icon(<path d="M2 5h16M2 10h16M2 15h16" />);
export const CloseIcon = icon(<path d="M4 4l12 12M16 4L4 16" />);
export const CollapseIcon = icon(<path d="M3 3v14M16 10H7M11 5.5L6.5 10l4.5 4.5" />);
export const ExpandIcon = icon(<path d="M3 3v14M7 10h9M12 5.5l4.5 4.5-4.5 4.5" />);
