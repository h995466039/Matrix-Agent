import * as React from 'react'
import { Slot } from '@radix-ui/react-slot'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from '../../lib/utils'

const buttonVariants = cva(
  'inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-[10px] text-sm font-semibold transition-all duration-200 disabled:pointer-events-none disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-mint/60 [&_svg]:pointer-events-none [&_svg]:shrink-0',
  {
    variants: {
      variant: {
        default:
          'bg-mint text-[#04211a] hover:bg-mint-bright shadow-[0_10px_32px_-12px_rgba(99,230,196,0.65)] hover:shadow-[0_16px_40px_-12px_rgba(99,230,196,0.8)]',
        outline:
          'border border-line-strong bg-white/[0.03] text-ink hover:border-white/30 hover:bg-white/[0.07]',
        ghost: 'text-muted hover:bg-white/[0.05] hover:text-ink',
      },
      size: {
        default: 'h-10 px-4 py-2',
        sm: 'h-9 rounded-[9px] px-3 text-[13px]',
        lg: 'h-12 rounded-[11px] px-6 text-[15px]',
        icon: 'size-9',
      },
    },
    defaultVariants: { variant: 'default', size: 'default' },
  },
)

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : 'button'
    return <Comp className={cn(buttonVariants({ variant, size, className }))} ref={ref} {...props} />
  },
)
Button.displayName = 'Button'

export { buttonVariants }
