import { readFileSync } from 'node:fs';
import { UsageError } from './args.js';

/**
 * The text of a file `fix` may write back, or a refusal.
 *
 * Decoded fatally. Node's own `utf8` reading turns every byte sequence it does not recognise
 * into U+FFFD, so a windows-1252 page came back from `fix --write` with each accented letter
 * destroyed. A byte order mark is kept, because it is part of what gets written back.
 */
export function readEditable(path: string, label: string): string {
  const bytes = readFileSync(path);
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new UsageError(
      `${label} is not UTF-8, so fix cannot write it back without damaging it. Convert it ` +
        'first. No file was changed.',
    );
  }
}
