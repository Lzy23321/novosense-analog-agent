import type { ReactElement } from 'react'

export interface IconProps {
  readonly size?: number
  readonly className?: string
}

function Svg({
  size = 16,
  className,
  children,
}: IconProps & { readonly children: ReactElement | ReactElement[] }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className ? `ndl-icon ${className}` : 'ndl-icon'}
    >
      {children}
    </svg>
  )
}

export function IconLibrary({ size = 16, className }: IconProps) {
  return (
    <Svg size={size} className={className}>
      <path d="M3 5h4v14H3zM10 5h3v14h-3zM15 6l3-1 4 13-3 1z" />
    </Svg>
  )
}

export function IconCell({ size = 16, className }: IconProps) {
  return (
    <Svg size={size} className={className}>
      <rect x="6" y="6" width="12" height="12" rx="2" />
      <path d="M9 3v3m6-3v3M9 18v3m6-3v3M3 9h3m-3 6h3m12-6h3m-3 6h3" />
    </Svg>
  )
}

export function IconView({ size = 16, className }: IconProps) {
  return (
    <Svg size={size} className={className}>
      <path d="M2 12h5l3-8 4 16 3-8h5" />
    </Svg>
  )
}

export function IconCopy({ size = 15, className }: IconProps) {
  return (
    <Svg size={size} className={className}>
      <rect x="8" y="8" width="12" height="13" rx="2" />
      <path d="M15 8V4a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v11a1 1 0 0 0 1 1h4" />
    </Svg>
  )
}

export function IconCheck({ size = 15, className }: IconProps) {
  return (
    <Svg size={size} className={className}>
      <path d="m4 12 5 5L20 6" />
    </Svg>
  )
}

export function IconPin({ size = 15, className, filled = false }: IconProps & { readonly filled?: boolean }) {
  return (
    <Svg size={size} className={className}>
      <path
        d="M12 17v5M9 4h6l-1 5 3 3v1H7v-1l3-3-1-5z"
        fill={filled ? 'currentColor' : 'none'}
      />
    </Svg>
  )
}

export function IconSearch({ size = 15, className }: IconProps) {
  return (
    <Svg size={size} className={className}>
      <circle cx="10.5" cy="10.5" r="6" />
      <path d="m15 15 5 5" />
    </Svg>
  )
}

export function IconLink({ size = 15, className }: IconProps) {
  return (
    <Svg size={size} className={className}>
      <path d="m9 15 6-6m-5-2 2-2a5 5 0 0 1 7 7l-2 2M7 10l-2 2a5 5 0 0 0 7 7l2-2" />
    </Svg>
  )
}

export function IconSettings({ size = 15, className }: IconProps) {
  return (
    <Svg size={size} className={className}>
      <path d="M4 6h16M4 12h16M4 18h16" />
      <circle cx="9" cy="6" r="2" fill="currentColor" />
      <circle cx="15" cy="12" r="2" fill="currentColor" />
      <circle cx="10" cy="18" r="2" fill="currentColor" />
    </Svg>
  )
}

export function IconRefresh({ size = 15, className }: IconProps) {
  return (
    <Svg size={size} className={className}>
      <path d="M20 12a8 8 0 1 1-2.3-5.6L20 8.5" />
      <path d="M20 4v4.5h-4.5" />
    </Svg>
  )
}

export function IconWarning({ size = 15, className }: IconProps) {
  return (
    <Svg size={size} className={className}>
      <path d="M12 3 2.5 19.5h19L12 3z" />
      <path d="M12 10v4.5M12 17.2h.01" />
    </Svg>
  )
}

export function IconFolder({ size = 16, className }: IconProps) {
  return (
    <Svg size={size} className={className}>
      <path d="M3 7V5h7l2 3h9v11H3z" />
    </Svg>
  )
}

export function IconChevron({ size = 14, className, expanded = false }: IconProps & { readonly expanded?: boolean }) {
  return (
    <Svg size={size} className={className ? `${className} ${expanded ? 'ndl-chevron--open' : ''}` : expanded ? 'ndl-chevron--open' : undefined}>
      <path d="m9 6 6 6-6 6" />
    </Svg>
  )
}

export function IconPlus({ size = 15, className }: IconProps) {
  return (
    <Svg size={size} className={className}>
      <path d="M12 5v14M5 12h14" />
    </Svg>
  )
}

export function IconClose({ size = 15, className }: IconProps) {
  return (
    <Svg size={size} className={className}>
      <path d="M6 6l12 12M18 6 6 18" />
    </Svg>
  )
}

export function IconArrowRight({ size = 15, className }: IconProps) {
  return (
    <Svg size={size} className={className}>
      <path d="M5 12h14m-5-5 5 5-5 5" />
    </Svg>
  )
}

export function IconSwitch({ size = 15, className }: IconProps) {
  return (
    <Svg size={size} className={className}>
      <path d="M16 3l4 4-4 4M20 7H8" />
      <path d="M8 21l-4-4 4-4M4 17h12" />
    </Svg>
  )
}

export function IconEye({ size = 14, className }: IconProps) {
  return (
    <Svg size={size} className={className}>
      <path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6z" />
      <circle cx="12" cy="12" r="2.5" />
    </Svg>
  )
}
