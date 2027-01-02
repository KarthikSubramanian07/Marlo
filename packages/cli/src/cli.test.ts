import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { CalibrationTable, EXIT_CODES, FixReport } from '@trymarlo/schema';
import { StaticRenderer } from '@trymarlo/render';
import { renderSarif, renderTerminal } from '@trymarlo/report';

import { exitCodeFor, newRunId, scan } from './pipeline.js';
import {
  TABLE_BY_RENDERER,
  calibrationTableFor,
  describeTableChoice,
  locateTable,
  tableCandidates,
} from './table.js';

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const table = CalibrationTable.parse(
  JSON.parse(readFileSync(resolve(ROOT, 'calibration/table.json'), 'utf8')),
);

/**
 * A page with one clear instance of each category Marlo claims, plus two things it should
 * not report: a correctly labelled field and a correctly hidden decorative image.
 */
const BROKEN = `<!DOCTYPE html>
<html>
<head><meta name="viewport" content="width=device-width, user-scalable=no"></head>
<body>
  <img src="logo.png">
  <a href="/basket"></a>
  <input type="text" placeholder="Email">
  <h2></h2>
  <div role="checkbox" aria-checked="yes">Subscribe</div>
  <div aria-hidden="true"><button>Buy</button></div>
  <p id="dup">a</p><p id="dup">b</p>

  <label for="ok">Full name</label><input type="text" id="ok">
  <img src="divider.png" alt="">
</body>
</html>`;

const CLEAN = `<!DOCTYPE html>
<html lang="en">
<head><title>Checkout</title><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body>
  <h1>Checkout</h1>
  <label for="email">Email</label><input type="text" id="email">
  <a href="/basket">Back to basket</a>
  <img src="divider.png" alt="">
</body>
</html>`;

describe('the pipeline', () => {
  let report: Awaited<ReturnType<typeof scan>>;

  beforeAll(async () => {
    const renderer = new StaticRenderer();
    report = await scan({
      targets: [{ label: 'broken.html', html: BROKEN }],
      renderer,
      table,
      marloVersion: '0.1.0-test',
    });
    await renderer.dispose();
  });

  it('finds the violations that are there', () => {
    const found = new Set(report.pages[0]?.findings.map((f) => f.actRuleId));
    // Each of these is a distinct category the product spec commits to.
    for (const expected of ['b5c3f8', '2779a5', 'b4f0c3', 'c487ae', 'e086e5', '3ea0c8', '6cfa84']) {
      expect(found, `expected to find ${expected}`).toContain(expected);
    }
  });

  it('does not report the field that is labelled correctly', () => {
    // The negative case. A tool that reports a correctly labelled input has taught the
    // developer to stop reading its output.
    const fieldFindings = report.pages[0]?.findings.filter((f) => f.actRuleId === 'e086e5') ?? [];
    for (const finding of fieldFindings) {
      expect(finding.verdict.target.snippet).not.toContain('id="ok"');
    }
  });

  it('crashes on nothing', () => {
    // Thirteen rules crashed the first time this ran, because the HTML CodeSniffer adapter
    // treated a DOM node as a string. A crash is never a pass, so it showed up loudly, but
    // it also meant thirteen rules went unmeasured.
    expect(report.totals.errored).toBe(0);
  });

  it('reports contrast as not evaluated rather than passing', () => {
    expect(report.totals.notEvaluated).toBeGreaterThan(0);
    const notEvaluated = report.coverage.notEvaluated.map((n) => n.actRuleId);
    expect(notEvaluated).toContain('afw4f7');
    // And never as a finding, which would be a verdict computed from unresolved styles.
    expect(report.pages[0]?.findings.map((f) => f.actRuleId)).not.toContain('afw4f7');
  });

  it('attaches the measured accuracy to every finding', () => {
    for (const finding of report.pages[0]?.findings ?? []) {
      expect(['calibrated', 'uncalibrated']).toContain(finding.confidence.source);
      if (finding.confidence.source === 'calibrated') {
        expect(finding.confidence.sampleSize).toBeGreaterThan(0);
      }
    }
  });

  it('states coverage as a fraction of the published denominator', () => {
    expect(report.coverage.publishedActRules).toBe(94);
    expect(report.coverage.implemented).toBe(41);
  });

  it('records where the invariant was enforced', () => {
    // On this page Marlo catches the placeholder-only input where the routed engine does
    // not, so the invariant fires. Asserting it here rather than only in the report package
    // proves the wiring reaches the surface.
    const enforced = report.invariantEnforced.map((i) => i.actRuleId);
    expect(enforced.length).toBeGreaterThan(0);
  });

  it('produces a report that validates against the schema', () => {
    expect(() => renderSarif(report)).not.toThrow();
    expect(report.schemaVersion).toBe(1);
  });

  it('names the scanned file in SARIF, as a URI', async () => {
    // The artifact URI used to be the finding's selector, so a code scanning service was told
    // about a file called `input#postcode`.
    const renderer = new StaticRenderer();
    const uriFor = async (label: string): Promise<unknown[]> => {
      const scanned = await scan({
        targets: [{ label, html: '<html><body><button></button></body></html>' }],
        renderer,
        table,
        marloVersion: '0.1.0-test',
        rules: ['97a4e1'],
      });
      const log = JSON.parse(renderSarif(scanned)) as {
        runs: {
          results: {
            locations: {
              physicalLocation: { artifactLocation: { uri: string } };
              logicalLocations: { name: string }[];
            }[];
          }[];
        }[];
      };
      const [location] = log.runs[0]?.results[0]?.locations ?? [];
      return [
        location?.physicalLocation.artifactLocation.uri,
        location?.logicalLocations.map((l) => l.name),
      ];
    };
    for (const [label, uri] of [
      ['pages/checkout.html', 'pages/checkout.html'],
      ['./pages/checkout.html', 'pages/checkout.html'],
      ['my pages/50% off #1?.html', 'my%20pages/50%25%20off%20%231%3F.html'],
      ['/srv/site/a.html', 'file:///srv/site/a.html'],
      ['C:\\site\\a.html', 'file:///C:/site/a.html'],
      ['https://example.test/a?b=1#c', 'https://example.test/a?b=1#c'],
    ] as const) {
      expect(await uriFor(label)).toEqual([uri, ['button']]);
    }
    await renderer.dispose();
  });

  it('gives a clean page no findings', async () => {
    const renderer = new StaticRenderer();
    const clean = await scan({
      targets: [{ label: 'clean.html', html: CLEAN }],
      renderer,
      table,
      marloVersion: '0.1.0-test',
    });
    await renderer.dispose();
    // Not zero findings on the whole page necessarily: a page with no main landmark is a
    // real finding for some rules. But none of the ones this page fixed.
    const found = new Set(clean.pages[0]?.findings.map((f) => f.actRuleId));
    for (const fixed of ['b5c3f8', '2779a5', 'b4f0c3', 'e086e5']) {
      expect(found, `${fixed} should not fire on the clean page`).not.toContain(fixed);
    }
  });
});

describe('exit codes', () => {
  const base = {
    totals: { errored: 0, notEvaluated: 0, findings: 0 },
  } as unknown as Awaited<ReturnType<typeof scan>>;

  it('is clean with nothing found', () => {
    expect(exitCodeFor(base, false)).toBe(EXIT_CODES.clean);
  });

  it('is findings when there are findings', () => {
    const withFindings = { ...base, totals: { ...base.totals, findings: 3 } };
    expect(exitCodeFor(withFindings, false)).toBe(EXIT_CODES.findings);
  });

  it('ranks incomplete above findings', () => {
    // A caller treating 1 as "there is work to do" would otherwise read an incomplete
    // measurement as a complete one.
    const both = { ...base, totals: { ...base.totals, findings: 3, errored: 1 } };
    expect(exitCodeFor(both, false)).toBe(EXIT_CODES.incomplete);
  });

  it('only fails on skipped rules when asked', () => {
    const skipped = { ...base, totals: { ...base.totals, notEvaluated: 2 } };
    expect(exitCodeFor(skipped, false)).toBe(EXIT_CODES.clean);
    expect(exitCodeFor(skipped, true)).toBe(EXIT_CODES.incomplete);
  });
});

describe('the terminal surface', () => {
  it('is complete without colour', async () => {
    const renderer = new StaticRenderer();
    const report = await scan({
      targets: [{ label: 'broken.html', html: BROKEN }],
      renderer,
      table,
      marloVersion: '0.1.0-test',
    });
    await renderer.dispose();

    const plain = renderTerminal(report, { colour: false });

    // Severity survives without colour, because it is a text mark.
    expect(plain).toMatch(/critical/);
    expect(plain).toContain('▲');
    // No escape sequences at all when colour is off.
    expect(plain).not.toMatch(/\[/);
    // What was not examined appears before the findings.
    expect(plain.indexOf('NOT EXAMINED')).toBeLessThan(plain.indexOf('critical'));
    expect(plain).toContain('This is not a pass');
    // And the reader is told where the numbers came from.
    expect(plain).toContain('calibration');
  });

  it('points a clean page at the criteria no scan examines, and names them', async () => {
    // Issue #162. A clean page is where 2.5.8 Target Size, which has no ACT rule, gets
    // read as a pass, so the limit is stated there as well as in the summary.
    const renderer = new StaticRenderer();
    const report = await scan({
      targets: [{ label: 'clean.html', html: CLEAN }],
      renderer,
      table,
      marloVersion: '0.1.0-test',
    });
    await renderer.dispose();

    // The fixture keeps findings some rules rightly raise, so its pages are emptied here to
    // reach the branch a page with nothing to report takes.
    const clean = { ...report, pages: report.pages.map((p) => ({ ...p, findings: [] })) };
    const plain = renderTerminal(clean, { colour: false });
    expect(plain).toContain('no findings');
    const pointer = plain.indexOf('Criteria with no ACT rule were not examined');
    const summary = plain.indexOf('  not examined: ');
    expect(pointer).toBeGreaterThan(-1);
    expect(summary).toBeGreaterThan(pointer);
    expect(plain.slice(summary)).toContain('2.5.8');
  });
});

describe('the marlo command', () => {
  const bin = resolve(ROOT, 'packages/cli/dist/bin.js');
  let built = false;

  beforeAll(() => {
    try {
      readFileSync(bin);
      built = true;
    } catch {
      built = false;
    }
  });

  /**
   * `out` is stdout alone and `err` is stderr alone.
   *
   * They are kept apart because the machine-readable modes write to stdout and must be
   * parseable on their own. The first version concatenated them and the SARIF test failed
   * on whatever else the process had said.
   */
  function run(args: readonly string[]): { code: number; out: string; err: string } {
    try {
      const out = execFileSync('node', [bin, ...args], {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { code: 0, out, err: '' };
    } catch (error) {
      const e = error as { status?: number; stdout?: string; stderr?: string };
      return { code: e.status ?? 1, out: e.stdout ?? '', err: e.stderr ?? '' };
    }
  }

  it('prints help and exits clean', () => {
    if (!built) return;
    const { code, out } = run(['--help']);
    expect(code).toBe(EXIT_CODES.clean);
    expect(out).toContain('marlo scan');
    // The help text says what is not built, rather than offering a flag that does nothing.
    expect(out).toContain('NOT YET');
  });

  it('reports an unreadable file for `fix` rather than a stack', () => {
    // `fix` used to be a stub that refused. It is implemented now, so the interesting assertion
    // is that a missing file is still a clean usage error.
    if (!built) return;
    const { code, err } = run(['fix', 'does-not-exist.html']);
    expect(code).toBe(EXIT_CODES.usage);
    expect(err).toContain('marlo:');
    expect(err).not.toContain('at Object.');
  });

  it('exits 1 on a page with findings', () => {
    if (!built) return;
    const dir = mkdtempSync(join(tmpdir(), 'marlo-cli-'));
    const file = join(dir, 'broken.html');
    writeFileSync(file, BROKEN, 'utf8');
    const { code, out } = run(['scan', file, '--no-color']);
    expect(code).toBe(EXIT_CODES.findings);
    expect(out).toContain('finding');
  });

  it('emits valid JSON and valid SARIF', () => {
    if (!built) return;
    const dir = mkdtempSync(join(tmpdir(), 'marlo-cli-'));
    const file = join(dir, 'broken.html');
    writeFileSync(file, BROKEN, 'utf8');

    const json = run(['scan', file, '--json']);
    expect(() => JSON.parse(json.out)).not.toThrow();

    const sarif = run(['scan', file, '--sarif']);
    const parsed: unknown = JSON.parse(sarif.out);
    expect(typeof parsed).toBe('object');
    const runs = Reflect.get(parsed as object, 'runs');
    expect(Array.isArray(runs)).toBe(true);
  });

  it('reports coverage as a fraction', () => {
    if (!built) return;
    const { code, out } = run(['coverage']);
    expect(code).toBe(EXIT_CODES.clean);
    expect(out).toMatch(/\d+ of 94 published ACT rules/);
  });

  it('explains a rule with both accuracy views', () => {
    if (!built) return;
    const { code, out } = run(['explain', 'c487ae']);
    expect(code).toBe(EXIT_CODES.clean);
    expect(out).toContain('ACT verdict');
    expect(out).toContain('strict');
  });

  /*
   * `marlo scan page.html --renderer static` used to try to open a file called `static` and
   * fail with ENOENT on a path nobody had typed. The file list was built by filtering argv for
   * anything not starting with a dash, which catches every flag value too.
   *
   * Nothing in this file caught it, because no test had ever passed a value to a flag. The
   * GitHub Action did, on its first run.
   */
  it('does not treat a flag value as a file to scan', () => {
    if (!built) return;
    const dir = mkdtempSync(join(tmpdir(), 'marlo-cli-'));
    const file = join(dir, 'broken.html');
    writeFileSync(file, BROKEN, 'utf8');

    const { code, err } = run(['scan', file, '--renderer', 'static']);
    expect(err).not.toContain('ENOENT');
    expect(err).not.toContain("open '");
    // Exit 1 because the page has findings, which is the scan having worked.
    expect(code).toBe(EXIT_CODES.findings);
  });

  it('rejects a value flag with nothing after it', () => {
    if (!built) return;
    const { code, err } = run(['scan', 'x.html', '--renderer']);
    expect(code).toBe(EXIT_CODES.usage);
    expect(err).toContain('needs a value');
  });

  it('rejects a value flag followed by another flag', () => {
    if (!built) return;
    const { code, err } = run(['scan', 'x.html', '--renderer', '--json']);
    expect(code).toBe(EXIT_CODES.usage);
    expect(err).toContain('needs a value');
  });

  it('fixes only what it can verify, and writes nothing without --write', () => {
    if (!built) return;
    const dir = mkdtempSync(join(tmpdir(), 'marlo-fix-'));
    const file = join(dir, 'broken.html');
    // Two findings, one of each kind. 78fd32 is the one codemod rule that currently
    // clears the auto-fix gate (precision 1.00 over 6 decision-bearing cases) and gets
    // fixed; b4f0c3 measures well on precision but over only 4 such cases, below the
    // sample floor, and stays flagged. The pairing is what "only what it can verify" means.
    const original =
      '<!doctype html><html lang="en"><head><title>t</title>' +
      '<meta name="viewport" content="width=device-width, user-scalable=no"></head>' +
      '<body><p style="line-height: 1em !important; max-width: 200px;">' +
      'The toy brought back fond memories of being lost in the rain forest.</p></body></html>';
    writeFileSync(file, original, 'utf8');

    const dry = run(['fix', file]);
    expect(dry.out).toContain('FIXED');
    expect(dry.out).toContain('nothing was written');
    // The whole point of a dry run.
    expect(readFileSync(file, 'utf8')).toBe(original);

    const applied = run(['fix', file, '--write']);
    expect(applied.out).toContain('written:');
    const after = readFileSync(file, 'utf8');
    expect(after).not.toBe(original);
    expect(after).not.toContain('!important');
    expect(after).toContain('user-scalable');
  }, 90_000);

  it('emits a FixReport on stdout for `fix --json`, and nothing else there', () => {
    if (!built) return;
    const dir = mkdtempSync(join(tmpdir(), 'marlo-fix-json-'));
    const file = join(dir, 'broken.html');
    // The same pairing as above: 78fd32 clears the gate and is fixed, b4f0c3 does not and
    // is flagged, so the report carries one repair of each kind.
    const original =
      '<!doctype html><html lang="en"><head><title>t</title>' +
      '<meta name="viewport" content="width=device-width, user-scalable=no"></head>' +
      '<body><p style="line-height: 1em !important; max-width: 200px;">' +
      'The toy brought back fond memories of being lost in the rain forest.</p></body></html>';
    writeFileSync(file, original, 'utf8');

    // Through a real pipe, the way `scan --json` is tested: a truncated write is the
    // failure this guards against (HONESTY.md entry 2), and it only happens on a pipe.
    const dry = run(['fix', file, '--json']);
    expect(dry.code).toBe(EXIT_CODES.findings);
    const report = FixReport.parse(JSON.parse(dry.out));
    expect(dry.out).not.toContain('nothing was written');
    expect(report.files).toHaveLength(1);
    const entry = report.files[0]!;
    expect(entry.target).toBe(file);
    expect(entry.source).toBe(original);
    expect(entry.written).toBe(false);
    expect(entry.repairs.some((r) => r.kind === 'fixed' && r.actRuleId === '78fd32')).toBe(true);
    expect(entry.repairs.some((r) => r.kind === 'flagged')).toBe(true);
    expect(report.totals.fixed).toBe(entry.repairs.filter((r) => r.kind === 'fixed').length);
    expect(readFileSync(file, 'utf8')).toBe(original);

    const applied = run(['fix', file, '--json', '--write']);
    const written = FixReport.parse(JSON.parse(applied.out));
    expect(written.files[0]?.written).toBe(true);
    expect(readFileSync(file, 'utf8')).not.toContain('!important');
  }, 90_000);

  it('fixes one rule on two elements', () => {
    // Two findings, and the codemod fixes the whole file for each of them. This threw "two
    // edits touch the same bytes" and wrote nothing.
    if (!built) return;
    const dir = mkdtempSync(join(tmpdir(), 'marlo-fix-two-'));
    const file = join(dir, 'two.html');
    const paragraph = (text: string): string =>
      `<p style='font-family: "Inter"; line-height: 1em !important; max-width: 200px'>${text}</p>`;
    const text = 'The toy brought back fond memories of being lost in the rain forest.';
    const page = (body: string): string =>
      `<!doctype html><html lang="en"><head><title>t</title></head><body>${body}</body></html>`;
    writeFileSync(file, page(paragraph(text) + paragraph(text)), 'utf8');

    const { code, out, err } = run(['fix', file, '--rule', '78fd32', '--write']);
    expect(err).toBe('');
    expect(code).toBe(EXIT_CODES.findings);
    expect(out).toContain('2 verified');
    const fixed = paragraph(text).replace(' !important', '');
    expect(readFileSync(file, 'utf8')).toBe(page(fixed + fixed));
  }, 90_000);

  it('leaves every file alone when one of them is not UTF-8', () => {
    if (!built) return;
    const dir = mkdtempSync(join(tmpdir(), 'marlo-fix-latin1-'));
    const page = (text: string): string =>
      '<!doctype html><html lang="en"><head><title>t</title></head><body>' +
      `<p style="line-height: 1em !important; max-width: 200px">${text} brought back fond ` +
      'memories of being lost in the rain forest.</p></body></html>';
    const good = join(dir, 'good.html');
    const latin1 = join(dir, 'latin1.html');
    writeFileSync(good, page('The toy'), 'utf8');
    const bytes = Buffer.from(page('The caf\u00e9'), 'latin1');
    writeFileSync(latin1, bytes);

    const { code, err } = run(['fix', good, latin1, '--write']);
    expect(code).toBe(EXIT_CODES.usage);
    expect(err).toContain('not UTF-8');
    expect(readFileSync(latin1).equals(bytes)).toBe(true);
    expect(readFileSync(good, 'utf8')).toBe(page('The toy'));
  }, 90_000);

  it.each([['--rule', 'zzzzzz'], ['--rule=zzzzzz'], ['--renderer=chrome'], ['--fail-on-skiped']])(
    'exits 2 on %s rather than scanning without it',
    (...extra) => {
      if (!built) return;
      const { code, out, err } = run(['scan', 'apps/demo/clean.html', ...extra]);
      expect(code).toBe(EXIT_CODES.usage);
      expect(err).toContain('marlo --help');
      expect(out).toBe('');
    },
  );

  it('refuses to apply a mechanical fix for a rule measured below the threshold', () => {
    if (!built) return;
    const dir = mkdtempSync(join(tmpdir(), 'marlo-fix-'));
    const file = join(dir, 'spacing.html');
    const original =
      '<!doctype html><html lang="en"><head><title>t</title></head>' +
      '<body><p style="letter-spacing: 0.01em !important">x</p></body></html>';
    writeFileSync(file, original, 'utf8');

    const result = run(['fix', file, '--write']);
    // The gate biting on a fix that is mechanically correct. 24afc2 measures perfect
    // precision now, but over only 4 decision-bearing cases against a sample floor of 6,
    // and the measurement is printed rather than the refusal alone, so a reader can
    // disagree with either number.
    expect(result.out).toContain('below-threshold');
    expect(result.out).toMatch(/strict precision \d\.\d+ over \d+ official test cases/);
    expect(readFileSync(file, 'utf8')).toContain('!important');
  }, 90_000);

  it('says so, rather than nothing, when it will not fix a rule', () => {
    if (!built) return;
    const dir = mkdtempSync(join(tmpdir(), 'marlo-fix-'));
    const file = join(dir, 'lang.html');
    writeFileSync(file, '<html><head><title>t</title></head><body><p>x</p></body></html>', 'utf8');
    const result = run(['fix', file]);
    expect(result.out).toContain('FLAG');
    expect(result.out).toContain('you decide:');
  }, 90_000);

  it('rejects a renderer it does not have rather than silently using the static one', () => {
    if (!built) return;
    // Silently downgrading would report layout rules as not evaluated while the caller
    // believed they had been checked.
    const { code, err } = run(['scan', 'x.html', '--renderer', 'headless']);
    expect(code).toBe(EXIT_CODES.usage);
    expect(err).toContain('unknown renderer "headless"');
  });

  it('leaves the static terminal output without a table footer', () => {
    if (!built) return;
    // The footer belongs to the browser path, which has a choice of table. The static
    // path has one, and its output is held byte for byte by the e2e golden files.
    const file = resolve(ROOT, 'apps/demo/clean.html');
    const { out } = run(['scan', file]);
    expect(out).not.toContain('calibration table:');
  }, 90_000);
});

describe('which calibration table a scan reads', () => {
  it('reads the static table for the static renderer, whatever else exists', () => {
    expect(calibrationTableFor('static', () => true)).toEqual({
      relative: 'calibration/table.json',
      fellBack: false,
    });
  });

  it('reads the browser table for the browser renderer when it has been generated', () => {
    const asked: string[] = [];
    const choice = calibrationTableFor('browser', (relative) => {
      asked.push(relative);
      return true;
    });
    expect(choice).toEqual({ relative: 'calibration/browser.json', fellBack: false });
    expect(asked).toEqual(['calibration/browser.json']);
  });

  it('falls back to the static table and says so when the browser table is absent', () => {
    const choice = calibrationTableFor('browser', () => false);
    expect(choice).toEqual({ relative: 'calibration/table.json', fellBack: true });
    const line = describeTableChoice(choice);
    expect(line).toContain('calibration/table.json');
    expect(line).toContain('measured with the static renderer');
    expect(line).toContain('no calibration/browser.json was found');
  });

  it('does not apologise when nothing fell back', () => {
    const line = describeTableChoice({ relative: 'calibration/browser.json', fellBack: false });
    expect(line).toBe('  calibration table: calibration/browser.json');
  });

  it('looks inside an installed package before the repository root', () => {
    const pkg = '/srv/app/node_modules/@scope/cli';
    expect(tableCandidates('calibration/table.json', pkg)).toEqual([
      '/srv/app/node_modules/@scope/cli/calibration/table.json',
      '/srv/app/node_modules/calibration/table.json',
    ]);
    const shipped = (path: string) => path.startsWith(pkg);
    expect(locateTable('calibration/table.json', shipped, pkg)).toBe(
      '/srv/app/node_modules/@scope/cli/calibration/table.json',
    );
  });

  it('reads the root table in a checkout, where the package carries no copy', () => {
    const pkg = '/work/marlo/packages/cli';
    const atRoot = (path: string) => path === '/work/marlo/calibration/table.json';
    expect(locateTable('calibration/table.json', atRoot, pkg)).toBe(
      '/work/marlo/calibration/table.json',
    );
    expect(locateTable('calibration/table.json', () => false, pkg)).toBeNull();
  });

  it('keeps the two file names where the harness writes them', () => {
    expect(TABLE_BY_RENDERER).toEqual({
      static: 'calibration/table.json',
      browser: 'calibration/browser.json',
    });
  });
});

describe('run ids', () => {
  it('are 16 hex characters and unique', () => {
    const ids = new Set(Array.from({ length: 50 }, () => newRunId()));
    expect(ids.size).toBe(50);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{16}$/);
  });
});
