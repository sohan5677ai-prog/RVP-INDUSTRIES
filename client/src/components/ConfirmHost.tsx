import { useRef, useState, useSyncExternalStore } from 'react';
import { Dialog as DialogPrimitive } from 'radix-ui';
import { AlertTriangle, HelpCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import { currentDialog, settleDialog, subscribeDialogs, type DialogRequest } from '@/lib/confirm';

/** Draws confirmDialog() / promptDialog() requests. Mounted once, at the root. */
export function ConfirmHost() {
  const request = useSyncExternalStore(subscribeDialogs, currentDialog, () => null);
  return request ? <RequestDialog key={request.id} request={request} /> : null;
}

function RequestDialog({ request }: { request: DialogRequest }) {
  const isPrompt = request.kind === 'prompt';
  const prompt = isPrompt ? request.options : null;
  const destructive = request.kind === 'confirm' && !!request.options.destructive;
  const [value, setValue] = useState(prompt?.defaultValue ?? '');
  const [error, setError] = useState<string | null>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const okRef = useRef<HTMLButtonElement>(null);
  const fieldRef = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const { title, description, confirmLabel } = request.options;
  const Icon = destructive ? AlertTriangle : HelpCircle;

  function accept(e: React.FormEvent) {
    e.preventDefault();
    if (!prompt) return settleDialog(request, true);
    const problem = prompt.validate?.(value) ?? null;
    if (problem) return setError(problem);
    settleDialog(request, value);
  }

  const field = {
    id: 'confirm-host-field',
    ref: fieldRef,
    value,
    placeholder: prompt?.placeholder,
    'aria-invalid': !!error,
    'aria-describedby': error ? 'confirm-host-error' : undefined,
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      setValue(e.target.value);
      setError(null);
    },
  };

  return (
    <DialogPrimitive.Root open onOpenChange={(open) => { if (!open) settleDialog(request, null); }}>
      <DialogPrimitive.Portal>
        {/* Above every other dialog: a confirmation is always asked from one. */}
        <DialogPrimitive.Overlay className="fixed inset-0 z-[200] bg-black/55 animate-in fade-in-0" />
        <DialogPrimitive.Content
          role={isPrompt ? 'dialog' : 'alertdialog'}
          {...(description ? {} : { 'aria-describedby': undefined })}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            // Enter must not delete anything by reflex, so a destructive question
            // starts on the way out.
            const target = isPrompt ? fieldRef.current : destructive ? backRef.current : okRef.current;
            target?.focus();
          }}
          className="glass-strong fixed top-1/2 left-1/2 z-[201] max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-2xl p-5 outline-none animate-in fade-in-0 zoom-in-95 sm:p-6"
        >
          <form onSubmit={accept} className="space-y-5">
            <div className="flex items-start gap-3.5">
              <span
                className={cn(
                  'flex size-10 shrink-0 items-center justify-center rounded-lg',
                  destructive ? 'bg-destructive/12 text-destructive' : 'bg-primary/12 text-primary',
                )}
              >
                <Icon className="size-5" />
              </span>
              <div className="min-w-0 flex-1 space-y-1.5 pt-0.5">
                <DialogPrimitive.Title className="text-lg leading-snug font-semibold break-words">{title}</DialogPrimitive.Title>
                {description && (
                  <DialogPrimitive.Description className="text-sm break-words whitespace-pre-line text-muted-foreground">
                    {description}
                  </DialogPrimitive.Description>
                )}
              </div>
            </div>

            {prompt && (
              <div className="space-y-1.5">
                <Label htmlFor={field.id} className={prompt.label ? undefined : 'sr-only'}>{prompt.label ?? title}</Label>
                {prompt.multiline ? <Textarea rows={3} {...field} /> : <Input {...field} />}
                {error && <p id="confirm-host-error" role="alert" className="text-xs text-destructive">{error}</p>}
              </div>
            )}

            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <Button ref={backRef} type="button" variant="outline" onClick={() => settleDialog(request, null)}>
                Go back
              </Button>
              <Button ref={okRef} type="submit" variant={destructive ? 'destructive' : 'default'}>
                {confirmLabel ?? (isPrompt ? 'Save' : 'Continue')}
              </Button>
            </div>
          </form>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
