import * as React from "react"

import { cn } from "@/lib/utils"

/** One option of a set that is either on or off: filters, weekdays, quick picks. */
const ToggleChip = React.forwardRef<
  HTMLButtonElement,
  React.ComponentProps<"button"> & { active: boolean }
>(({ active, className, type = "button", ...props }, ref) => (
  <button
    ref={ref}
    type={type}
    data-slot="toggle-chip"
    aria-pressed={active}
    className={cn(
      "inline-flex items-center justify-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-[3px] focus-visible:ring-ring/35 disabled:pointer-events-none disabled:opacity-50",
      active
        ? "border-primary bg-primary text-primary-foreground"
        : "border-border bg-card text-muted-foreground hover:bg-accent hover:text-foreground",
      className
    )}
    {...props}
  />
))
ToggleChip.displayName = "ToggleChip"

export { ToggleChip }
