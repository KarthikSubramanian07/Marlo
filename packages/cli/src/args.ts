import { parseArgs } from 'node:util';
import type { ActRuleId } from '@trymarlo/schema';
import { findRule } from '@trymarlo/act';
import { IMPLEMENTED_RULES } from '@trymarlo/rules';
import type { ScanRenderer } from './table.js';

/**
 * The command line, read strictly.
 *
 * An argument Marlo does not act on is refused, never skipped. A misspelled
 * `--fail-on-skiped` that is ignored is a gate somebody believes is on, and `--rule` with an
 * id nothing implements is a scan that evaluates nothing and exits 0.
 */

/** A bad command line. `bin.ts` prints it and exits with the documented usage code. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

export interface CommandLine {
  readonly verb: string;
  /** What follows the verb and is not an option: files, or a rule id for `explain`. */
  readonly operands: readonly string[];
  readonly renderer: ScanRenderer;
  readonly rules: readonly ActRuleId[];
  readonly json: boolean;
  readonly sarif: boolean;
  readonly write: boolean;
  readonly failOnSkipped: boolean;
  readonly noColor: boolean;
}

const OPTIONS = {
  renderer: { type: 'string' },
  rule: { type: 'string', multiple: true },
  json: { type: 'boolean' },
  sarif: { type: 'boolean' },
  write: { type: 'boolean' },
  'fail-on-skipped': { type: 'boolean' },
  'no-color': { type: 'boolean' },
} as const;

type Option = keyof typeof OPTIONS;

/** What each command acts on. `no-color` is accepted everywhere, where it changes nothing. */
const ACCEPTED: ReadonlyMap<string, readonly Option[]> = new Map<string, readonly Option[]>([
  ['scan', ['renderer', 'rule', 'json', 'sarif', 'fail-on-skipped']],
  ['fix', ['renderer', 'rule', 'json', 'write']],
  ['explain', ['rule']],
  ['coverage', []],
]);

function parse(argv: readonly string[]) {
  try {
    return parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code: unknown =
      error instanceof Error && 'code' in error ? Reflect.get(error, 'code') : null;
    if (code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE') {
      const flag = (['renderer', 'rule'] as const).find((name) => message.includes(`--${name}`));
      if (flag !== undefined) throw new UsageError(`--${flag} needs a value`);
    }
    throw new UsageError(message);
  }
}

function rendererNamed(name: string): ScanRenderer {
  if (name === 'browser' || name === 'static') return name;
  throw new UsageError(`unknown renderer "${name}". Use static or browser.`);
}

function assertImplemented(actRuleId: string): void {
  if (IMPLEMENTED_RULES.includes(actRuleId)) return;
  throw new UsageError(
    findRule(actRuleId) === undefined
      ? `"${actRuleId}" is not a published ACT rule id, for example b5c3f8.`
      : `Marlo does not implement ${actRuleId}, so there is nothing to evaluate for it.`,
  );
}

export function parseCommandLine(argv: readonly string[]): CommandLine {
  const { values, positionals } = parse(argv);
  const [verb = '', ...operands] = positionals;

  const accepted = ACCEPTED.get(verb);
  if (accepted === undefined) throw new UsageError(`unknown command "${verb}"`);
  for (const name of Object.keys(values) as Option[]) {
    if (name !== 'no-color' && !accepted.includes(name)) {
      throw new UsageError(`${verb} does not take --${name}`);
    }
  }

  const renderer = rendererNamed(values.renderer ?? 'static');
  if (verb === 'fix' && renderer !== 'static') {
    throw new UsageError('fix verifies with the static renderer only. Leave --renderer out.');
  }
  if (values.json === true && values.sarif === true) {
    throw new UsageError('--json and --sarif both write to stdout. Pass one of them.');
  }
  const rules = values.rule ?? [];
  // explain reads the calibration table, which says for itself when it has no such rule.
  if (verb !== 'explain') rules.forEach(assertImplemented);

  return {
    verb,
    operands,
    renderer,
    rules,
    json: values.json ?? false,
    sarif: values.sarif ?? false,
    write: values.write ?? false,
    failOnSkipped: values['fail-on-skipped'] ?? false,
    noColor: values['no-color'] ?? false,
  };
}
