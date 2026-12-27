/**
 * Promise-based stand-ins for window.confirm / window.prompt.
 *
 *   if (await confirmDialog('Delete this loan? This cannot be undone.')) …
 *   const reason = await promptDialog({ title: 'Why?', required: true });
 *
 * A plain string is enough for most calls: the question becomes the title, the
 * rest the explanation, and the verb it opens with names the button and decides
 * whether it is red. Pass an object to spell any of that out.
 *
 * <ConfirmHost /> (mounted once in main.tsx) draws them, one at a time.
 */
export interface ConfirmOptions {
  title: string;
  description?: string;
  confirmLabel?: string;
  destructive?: boolean;
}

export interface PromptOptions {
  title: string;
  description?: string;
  label?: string;
  placeholder?: string;
  defaultValue?: string;
  confirmLabel?: string;
  multiline?: boolean;
  /** Return a message to refuse the value, or null to accept it. */
  validate?: (value: string) => string | null;
}

export type DialogRequest =
  | { id: number; kind: 'confirm'; options: ConfirmOptions; resolve: (ok: boolean) => void }
  | { id: number; kind: 'prompt'; options: PromptOptions; resolve: (value: string | null) => void };

const DESTRUCTIVE = /^(delete|remove|reverse|undo|void|cancel|reset|stop|close)\b/i;
const VERB = /^(delete|remove|reverse|undo|void|cancel|reset|stop|close|send|restore|reopen|re-open|mark|upload|fix|replace|continue|draw)\b/i;

/** Turn a one-line question into a title, an explanation and a named button. */
export function describeConfirm(message: string): ConfirmOptions {
  const text = message.trim().replace(/^are you sure you want to\s+/i, '');
  const asked = text.charAt(0).toUpperCase() + text.slice(1);
  const verb = VERB.exec(asked)?.[1];
  const q = asked.indexOf('?');
  // No recognisable question up front (server warnings, "This lorry has already
  // been purchased…"): keep the whole message together under a neutral title.
  if (!verb || q === -1 || q > 140) {
    return {
      title: 'Please confirm',
      description: asked,
      confirmLabel: 'Continue',
      destructive: /\b(delet|roll back|revers)/i.test(asked),
    };
  }
  const label = verb.charAt(0).toUpperCase() + verb.slice(1).toLowerCase();
  return {
    title: asked.slice(0, q + 1),
    description: asked.slice(q + 1).trim() || undefined,
    confirmLabel: label === 'Cancel' ? 'Yes, cancel it' : label,
    destructive: DESTRUCTIVE.test(verb),
  };
}

let queue: DialogRequest[] = [];
let nextId = 1;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export function subscribeDialogs(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export const currentDialog = (): DialogRequest | null => queue[0] ?? null;

export function settleDialog(request: DialogRequest, value: string | boolean | null) {
  if (!queue.some((r) => r.id === request.id)) return;
  queue = queue.filter((r) => r.id !== request.id);
  if (request.kind === 'confirm') request.resolve(value === true);
  else request.resolve(typeof value === 'string' ? value : null);
  emit();
}

export function confirmDialog(input: string | ConfirmOptions): Promise<boolean> {
  const options = typeof input === 'string' ? describeConfirm(input) : input;
  return new Promise((resolve) => {
    queue = [...queue, { id: nextId++, kind: 'confirm', options, resolve }];
    emit();
  });
}

/** Resolves to the typed text, or null when the user backs out. */
export function promptDialog(options: PromptOptions): Promise<string | null> {
  return new Promise((resolve) => {
    queue = [...queue, { id: nextId++, kind: 'prompt', options, resolve }];
    emit();
  });
}
