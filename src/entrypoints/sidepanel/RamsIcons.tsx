import React from 'react';

interface IconProps {
  size?: number;
  className?: string;
}

/**
 * Geometric, single stroke weight (1.5px), squared/mitered terminals, monochrome (`currentColor`)
 * icons adhering strictly to `.agents/skills/rams-braun-ui/references/components.md`.
 */
export function RamsIconPlay({ size = 12, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="square"
      strokeLinejoin="miter"
      className={className}
      aria-hidden="true"
    >
      <polygon points="3,2 10,6 3,10" />
    </svg>
  );
}

export function RamsIconPause({ size = 12, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="square"
      className={className}
      aria-hidden="true"
    >
      <line x1="4" y1="2.2" x2="4" y2="9.8" />
      <line x1="8" y1="2.2" x2="8" y2="9.8" />
    </svg>
  );
}

export function RamsIconPrev({ size = 12, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="square"
      strokeLinejoin="miter"
      className={className}
      aria-hidden="true"
    >
      <line x1="2.2" y1="2.2" x2="2.2" y2="9.8" />
      <polygon points="9.8,2.4 4.4,6 9.8,9.6" />
    </svg>
  );
}

export function RamsIconNext({ size = 12, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="square"
      strokeLinejoin="miter"
      className={className}
      aria-hidden="true"
    >
      <polygon points="2.2,2.4 7.6,6 2.2,9.6" />
      <line x1="9.8" y1="2.2" x2="9.8" y2="9.8" />
    </svg>
  );
}

export function RamsIconClose({ size = 11, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="square"
      className={className}
      aria-hidden="true"
    >
      <line x1="2.8" y1="2.8" x2="9.2" y2="9.2" />
      <line x1="9.2" y1="2.8" x2="2.8" y2="9.2" />
    </svg>
  );
}
