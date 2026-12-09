interface BrandMarkProps {
  size?: number
}

/**
 * Nested frames: the outer frame holds the inner one. It is the product's
 * containment model reduced to a mark, and inherits the surrounding ink color.
 */
export function BrandMark({ size = 20 }: BrandMarkProps) {
  return (
    <svg
      aria-hidden="true"
      className="brand-mark"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinejoin="round"
    >
      <rect x="2.75" y="2.75" width="18.5" height="18.5" rx="5" />
      <rect x="7.5" y="7.5" width="9" height="9" rx="2.25" opacity="0.55" />
      <circle cx="12" cy="12" r="1.15" fill="currentColor" stroke="none" />
    </svg>
  )
}
