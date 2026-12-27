import * as React from 'react'
import * as TabsPrimitive from '@radix-ui/react-tabs'
import { cn } from '../../lib/utils'

export const Tabs = TabsPrimitive.Root

export function TabsList({
  className,
  ...props
}: React.ComponentPropsWithoutRef<typeof TabsPrimitive.List>) {
  return <TabsPrimitive.List className={cn('flex flex-col gap-1', className)} {...props} />
}

export function TabsTrigger({
  className,
  ...props
}: React.ComponentPropsWithoutRef<typeof TabsPrimitive.Trigger>) {
  return (
    <TabsPrimitive.Trigger
      className={cn(
        'group flex w-full items-center gap-3 rounded-xl border border-transparent px-3.5 py-3 text-left text-muted transition-all duration-200 outline-none',
        'hover:bg-white/[0.035] hover:text-ink-2',
        'data-[state=active]:border-mint/30 data-[state=active]:bg-surface data-[state=active]:text-ink data-[state=active]:shadow-[inset_3px_0_0_#63e6c4]',
        className,
      )}
      {...props}
    />
  )
}

export function TabsContent({
  className,
  ...props
}: React.ComponentPropsWithoutRef<typeof TabsPrimitive.Content>) {
  return (
    <TabsPrimitive.Content
      className={cn('outline-none data-[state=active]:animate-fade-slide', className)}
      {...props}
    />
  )
}
