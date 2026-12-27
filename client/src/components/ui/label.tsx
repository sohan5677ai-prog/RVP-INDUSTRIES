import * as React from "react"
import { Label as LabelPrimitive } from "radix-ui"

import { cn } from "@/lib/utils"

function Label({
  className,
  ...props
}: React.ComponentProps<typeof LabelPrimitive.Root>) {
  return (
    <LabelPrimitive.Root
      data-slot="label"
      className={cn(
        "flex items-center gap-2 text-sm leading-none font-medium select-none group-data-[disabled=true]:pointer-events-none group-data-[disabled=true]:opacity-50 peer-disabled:cursor-not-allowed peer-disabled:opacity-50",
        className
      )}
      {...props}
    />
  )
}

/** Looks like a Label, for text above a read-out or a set of buttons - anything
 *  that is not one single field a real label could point at. */
function FieldCaption({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="field-caption"
      className={cn("flex items-center gap-2 text-sm leading-none font-medium", className)}
      {...props}
    />
  )
}

export { Label, FieldCaption }
