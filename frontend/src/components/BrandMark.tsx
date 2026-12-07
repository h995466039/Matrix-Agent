interface BrandMarkProps {
  size?: number
}

export function BrandMark({ size = 20 }: BrandMarkProps) {
  return (
    <svg
      aria-hidden="true"
      className="brand-mark"
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
    >
      <path
        d="M7 7v8.2a4.8 4.8 0 0 0 4.8 4.8H25"
        stroke="currentColor"
        strokeWidth="2"
      />
      <path
        d="M25 25v-8.2a4.8 4.8 0 0 0-4.8-4.8H7"
        stroke="currentColor"
        strokeWidth="2"
        strokeDasharray="2.4 2.4"
        opacity=".62"
      />
      <circle cx="7" cy="7" r="2.5" fill="var(--amber)" />
      <circle cx="25" cy="25" r="2.5" fill="currentColor" />
      <circle cx="16" cy="16" r="2" fill="currentColor" />
    </svg>
  )
}
