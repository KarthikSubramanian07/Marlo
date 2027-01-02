import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { UsageError, parseCommandLine } from './args.js';
import { readEditable } from './source.js';

/**
 * Whatever Marlo would not act on has to be refused. Each of these used to run, exit 0 or 1
 * like any other scan, and do something other than what was typed.
 */
describe('the command line', () => {
  it.each([
    ['a misspelled option', ['scan', 'a.html', '--fail-on-skiped'], '--fail-on-skiped'],
    ['a short option nobody defined', ['scan', 'a.html', '-q'], '-q'],
    ['a value on an option that takes none', ['scan', 'a.html', '--json=yes'], '--json'],
    ['a rule id nothing publishes', ['scan', 'a.html', '--rule', 'zzzzzz'], 'zzzzzz'],
    ['the same, joined with =', ['scan', 'a.html', '--rule=zzzzzz'], 'zzzzzz'],
    ['the same, for fix', ['fix', 'a.html', '--rule', 'zzzzzz'], 'zzzzzz'],
    ['a published rule Marlo does not implement', ['scan', 'a', '--rule=0ssw9k'], 'not implement'],
    ['an unknown renderer, joined with =', ['scan', 'a.html', '--renderer=chrome'], 'chrome'],
    ['an option another command takes', ['scan', 'a.html', '--write'], 'scan does not take'],
    ['an option another command takes', ['coverage', '--json'], 'coverage does not take'],
    ['a renderer fix cannot use', ['fix', 'a.html', '--renderer', 'browser'], 'static'],
    ['two payloads for one stdout', ['scan', 'a.html', '--json', '--sarif'], 'Pass one'],
    ['a value flag with nothing after it', ['scan', 'a.html', '--rule'], '--rule needs a value'],
    ['a value flag before another', ['scan', '--renderer', '--json'], '--renderer needs a value'],
    ['an unknown command', ['sacn', 'a.html'], 'unknown command "sacn"'],
    ['a name every object answers to', ['constructor'], 'unknown command "constructor"'],
  ])('refuses %s', (_, argv, named) => {
    expect(() => parseCommandLine(argv)).toThrow(UsageError);
    expect(() => parseCommandLine(argv)).toThrow(named);
  });

  it('reads both spellings of an option that takes a value', () => {
    for (const argv of [
      ['scan', 'a.html', '--renderer', 'browser', '--rule', 'b5c3f8', '--rule', '2779a5', 'b.html'],
      ['scan', 'a.html', '--renderer=browser', '--rule=b5c3f8', '--rule=2779a5', 'b.html'],
    ]) {
      expect(parseCommandLine(argv)).toEqual({
        verb: 'scan',
        operands: ['a.html', 'b.html'],
        renderer: 'browser',
        rules: ['b5c3f8', '2779a5'],
        json: false,
        sarif: false,
        write: false,
        failOnSkipped: false,
        noColor: false,
      });
    }
  });

  it('leaves it to the table to say which rules explain knows', () => {
    expect(parseCommandLine(['explain', '--rule', '0ssw9k']).rules).toEqual(['0ssw9k']);
  });
});

describe('the text fix writes back', () => {
  const file = (bytes: Uint8Array): string => {
    const path = join(mkdtempSync(join(tmpdir(), 'marlo-source-')), 'page.html');
    writeFileSync(path, bytes);
    return path;
  };

  it('refuses bytes that are not UTF-8', () => {
    // windows-1252 "café". Read as UTF-8 the last letter is gone for good.
    const path = file(Buffer.from('<p>caf\xe9</p>', 'latin1'));
    expect(() => readEditable(path, 'page.html')).toThrow(/page\.html is not UTF-8/);
  });

  it('gives back exactly the bytes it read, a byte order mark included', () => {
    const path = file(Buffer.from('\ufeff<p>caf\u00e9 \u{1f600}</p>\r\n', 'utf8'));
    expect(Buffer.from(readEditable(path, 'x'), 'utf8')).toEqual(readFileSync(path));
  });
});
