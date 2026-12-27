import * as React from 'react'
import { Slot } from '@radix-ui/react-slot'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from '../../lib/utils'

const buttonVariants = cva(
  'inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-[11px] text-sm font-semibold transition-all duration-200 disabled:pointer-events-none disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-mint/50 [&_svg]:pointer-events-none [&_svg]:shrink-0',
  {
    variants: {
      variant: {
        default:
          'bg-ink text-paper hover:bg-[#1f2c28] shadow-[0_10px_26px_-14px_rgba(16,21,19,0.75)]',
        accent:
          'bg-mint-bright text-ink border border-ink hover:bg-[#96f0dc] shadow-[0_10px_26px_-14px_rgba(16,21,19,0.5)]',
        outline:
          'border border-ink/20 bg-transparent text-ink hover:border-ink/50 hover:bg-ink/[0.04]',
        outlineLight:
          'border border-white/20 bg-white/[0.03] text-paper hover:border-white/45 hover:bg-white/[0.08]',
        light: 'bg-paper text-ink hover:bg-white',
        ghost: 'text-muted hover:bg-ink/[0.05] hover:text-ink',
      },
      size: {
        default: 'h-10 px-4 py-2',
        sm: 'h-9 rounded-[10px] px-3.5 text-[13px]',
        lg: 'h-12 rounded-[12px] px-6 text-[15px]',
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
