import * as React from 'react'
import { Slot } from '@radix-ui/react-slot'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from '../../lib/utils'

const buttonVariants = cva(
  'inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-full text-sm font-semibold transition-all duration-200 active:scale-[0.97] disabled:pointer-events-none disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-light/60 [&_svg]:pointer-events-none [&_svg]:shrink-0',
  {
    variants: {
      variant: {
        default:
          'grad-blue text-white shadow-[0_10px_34px_-12px_rgba(79,124,255,0.75)] hover:brightness-110 hover:shadow-[0_14px_40px_-12px_rgba(79,124,255,0.9)]',
        outline:
          'border border-white/15 bg-white/[0.04] text-white hover:border-white/30 hover:bg-white/[0.09]',
        glass:
          'border border-white/14 bg-[#0b101c]/70 text-white backdrop-blur-md hover:border-white/30 hover:bg-[#111a2c]/80',
        ghost: 'text-muted hover:bg-white/[0.06] hover:text-white',
      },
      size: {
        default: 'h-10 px-4.5 py-2',
        sm: 'h-9 px-4 text-[13px]',
        lg: 'h-12 px-6 text-[15px]',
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
