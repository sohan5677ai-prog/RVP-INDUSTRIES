import * as React from "react"

import { cn } from "@/lib/utils"

/** The browser's own <select>, dressed to match Input. For short, dense lists;
 *  use Select or Combobox when the list needs search or rich options. */
const NativeSelect = React.forwardRef<HTMLSelectElement, React.ComponentProps<"select">>(
  ({ className, ...props }, ref) => (
    <select
      ref={ref}
      data-slot="native-select"
      className={cn(
        "glass-thin h-9 rounded-lg border border-input px-2.5 text-sm text-foreground transition-[color,box-shadow,border-color] outline-none disabled:cursor-not-allowed disabled:opacity-50",
        "hover:border-ring/40 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/30",
        className
      )}
      {...props}
    />
  )
)
NativeSelect.displayName = "NativeSelect"

export { NativeSelect }
