import type {
  ActRuleId,
  CalibrationTable,
  Edit,
  EngineReport,
  Finding,
  Flag,
  Outcome,
  Repair,
  RuleResult,
  Verification,
  VerifiedFix,
} from '@trymarlo/schema';
import type { Renderer } from '@trymarlo/render';
import { meetsAutoFixThreshold } from '@trymarlo/act';
import { IMPLEMENTED_RULES } from '@trymarlo/rules';
import { applyEdits, isIdempotent } from './apply.js';
import { runCodemod } from './codemod.js';

/**
 * The verification loop.
 *
 * `Repair = VerifiedFix | Flag` has been in the schema since the first package, with no
 * `attempted` case and no verification-optional variant, so an unverified fix has never had a
 * representation to construct. This is the code that has to earn the `VerifiedFix` side of it.
 *
 * THREE QUESTIONS, ANSWERED SEPARATELY
 *
 * `Verification` asks whether the target rule closed, whether anything else broke, and whether
 * applying the edits twice is the same as applying them once. They are separate fields because
 * passing two and failing the third is a fix that broke something else, and that has to become a
 * flag rather than a success with a footnote.
 *
 * The second question is the one that matters most and is easiest to skip. A codemod that closes
 * its target and opens a different violation has made the page worse while reporting a win.
 *
 * WHAT THE RENDERER CANNOT VERIFY, IT DOES NOT VERIFY
 *
 * Re-running the engines means re-rendering, and on a renderer with no layout the
 * layout-dependent rules come back `unsupported` before the edit and `unsupported` after it.
 * That is not evidence that anything closed. `FlagReason` has `renderer-cannot-verify` for
 * exactly this, and a fix for such a rule is flagged even when the edit is obviously right.
 */

export interface RepairContext {
  readonly html: string;
  readonly file: string;
  readonly renderer: Renderer;
  readonly table: CalibrationTable;
  /** Runs every engine over a rendered page. Injected so this file has no engine import. */
  readonly evaluate: (
    html: string,
    rules: readonly ActRuleId[],
  ) => Promise<readonly EngineReport[]>;
}

/** Collapses one engine's result for a rule to the outcome the protocol grades. */
function collapse(result: RuleResult | undefined): Outcome | 'unsupported' | 'error' | null {
  if (result === undefined) return null;
  if (result.status === 'unsupported') return 'unsupported';
  if (result.status === 'error') return 'error';
  if (result.verdicts.length === 0) return 'inapplicable';
  if (result.verdicts.some((v) => v.outcome === 'failed')) return 'failed';
  if (result.verdicts.some((v) => v.outcome === 'cantTell')) return 'cantTell';
  if (result.verdicts.some((v) => v.outcome === 'passed')) return 'passed';
  return 'inapplicable';
}

function outcomesFor(
  reports: readonly EngineReport[],
  actRuleId: ActRuleId,
): ReadonlyMap<string, Outcome | 'unsupported' | 'error' | null> {
  const out = new Map<string, Outcome | 'unsupported' | 'error' | null>();
  for (const report of reports) {
    out.set(report.engine, collapse(report.results.find((r) => r.actRuleId === actRuleId)));
  }
  return out;
}

/** How many elements one engine failed on one rule, or null where it gave no answer. */
function failureCount(result: RuleResult | undefined): number | null {
  if (result?.status !== 'ok') return null;
  return result.verdicts.filter((v) => v.outcome === 'failed').length;
}

/**
 * Everything that got worse, per engine and per rule.
 *
 * Per engine, because a rule one engine already failed can start failing in another. Counted,
 * because a rule that already failed on one element can start failing on a second. An engine
 * that answered before the edit and crashes after it is here as well: nobody can say what it
 * would have found, and that is not "nothing else broke".
 */
function regressionsBetween(
  before: readonly EngineReport[],
  after: readonly EngineReport[],
): Verification['regressions'] {
  const outcome = (result: RuleResult | undefined): Outcome => {
    const collapsed = collapse(result);
    return collapsed === null || collapsed === 'unsupported' || collapsed === 'error'
      ? 'cantTell'
      : collapsed;
  };
  const out: Verification['regressions'] = [];
  for (const report of after) {
    const earlier = before.find((r) => r.engine === report.engine);
    for (const result of report.results) {
      const previous = earlier?.results.find((r) => r.actRuleId === result.actRuleId);
      const wasFailing = failureCount(previous);
      const nowFailing = failureCount(result);
      const worse =
        nowFailing === null
          ? result.status === 'error' && wasFailing !== null
          : nowFailing > (wasFailing ?? 0);
      if (!worse) continue;
      out.push({
        actRuleId: result.actRuleId,
        engine: report.engine,
        before: outcome(previous),
        after: outcome(result),
      });
    }
  }
  return out;
}

/**
 * Whether the measured accuracy of the engine reporting this rule clears the published gate.
 *
 * The gate is on precision rather than recall, deliberately. A missed violation is a gap you
 * already had. A wrong fix is a change to your code that you did not ask for.
 */
export interface ThresholdCheck {
  readonly permitted: boolean;
  readonly strictPrecision: number | null;
  readonly strictRecall: number | null;
  readonly threshold: number;
  readonly sampleSize: number;
}

export function checkThreshold(
  table: CalibrationTable,
  actRuleId: ActRuleId,
  engine: string,
): ThresholdCheck {
  const entry = table.entries.find((e) => e.actRuleId === actRuleId && e.engine === engine);
  const threshold = table.autoFixThreshold.minStrictPrecision;
  // The decisions the precision above is actually computed from: true and false
  // positives and false negatives. Not `entry.testCaseCount`, which also counts
  // inapplicable and unsupported cases that never produced a judgment at all and would
  // let a rule with a large corpus but almost no real examples look amply sampled. This
  // has to be the same count `meetsAutoFixThreshold` uses to set `autoFixPermitted` in
  // the calibration table, or this gate and the published table can disagree about a
  // rule the table says is not safe to auto-fix.
  const sampleSize = entry
    ? entry.strict.truePositives + entry.strict.falsePositives + entry.strict.falseNegatives
    : 0;
  return {
    permitted: entry !== undefined && meetsAutoFixThreshold(entry.strict, table.autoFixThreshold),
    strictPrecision: entry?.strict.precision ?? null,
    strictRecall: entry?.strict.recall ?? null,
    threshold,
    sampleSize,
  };
}

function flag(
  finding: Finding,
  reason: Flag['reason'],
  explanation: string,
  humanDecision: string,
  extras: Partial<Flag> = {},
): Flag {
  return {
    kind: 'flagged',
    finding,
    reason,
    explanation,
    humanDecision,
    corroboratedBy: finding.agreedBy.length > 0 ? [...finding.agreedBy] : [finding.reportedBy],
    disagreements: [...finding.disagreements],
    thresholdEvidence: null,
    unverifiedEdits: [],
    failedVerification: null,
    ...extras,
  };
}

/**
 * Turns one finding into a repair.
 *
 * Reads as a sequence of refusals, and that ordering is the design. Every reason to decline is
 * checked before anything is applied, so the expensive path is only taken for a finding that has
 * already earned it.
 */
export async function repairFinding(finding: Finding, context: RepairContext): Promise<Repair> {
  const { actRuleId } = finding;

  // 1. Is there a mechanical fix at all?
  const codemod = runCodemod({ html: context.html, file: context.file, actRuleId });
  if (codemod.edits.length === 0) {
    const reason: Flag['reason'] =
      codemod.declined?.includes('located') === true ? 'source-not-located' : 'needs-refactor';
    return flag(
      finding,
      reason,
      codemod.declined ?? 'no mechanical fix exists for this rule.',
      'Decide what the correct markup is. Marlo located the problem and stopped there.',
    );
  }

  // 2. Does the engine that reported it measure well enough to be trusted with an edit?
  const threshold = checkThreshold(context.table, actRuleId, finding.reportedBy);
  // `permitted` already implies a measured precision; the second test is what lets the
  // type system carry that fact into the fix rather than asserting it.
  if (!threshold.permitted || threshold.strictPrecision === null) {
    return flag(
      finding,
      threshold.strictPrecision === null ? 'uncalibrated' : 'below-threshold',
      threshold.strictPrecision === null
        ? `No engine has measured accuracy for ${actRuleId}, so there is no threshold for it to ` +
            'clear. Marlo generated a fix and will not apply one it cannot justify.'
        : `${finding.reportedBy} reports ${actRuleId} with strict precision ` +
            `${threshold.strictPrecision.toFixed(2)} over ${String(threshold.sampleSize)} official ` +
            `test cases, against a threshold of ${threshold.threshold.toFixed(2)}. The fix below is ` +
            'mechanical and is still not applied, because the detection it rests on is not ' +
            'accurate enough.',
      'Read the generated change and apply it if you agree. Reporting a false positive on this ' +
        'rule is the fastest way to move the number.',
      {
        thresholdEvidence: {
          strictPrecision: threshold.strictPrecision,
          strictRecall: threshold.strictRecall,
          threshold: threshold.threshold,
          sampleSize: threshold.sampleSize,
        },
        unverifiedEdits: [...codemod.edits],
      },
    );
  }

  // 3. Can this renderer even tell whether the fix worked?
  const started = Date.now();
  const before = await context.evaluate(context.html, IMPLEMENTED_RULES);
  const beforeOutcomes = outcomesFor(before, actRuleId);
  if ([...beforeOutcomes.values()].every((o) => o === 'unsupported' || o === null)) {
    return flag(
      finding,
      'renderer-cannot-verify',
      `Every engine reported ${actRuleId} as unsupported on the ${context.renderer.id} renderer, ` +
        'so re-running them after an edit would prove nothing. An unverifiable fix is a flag ' +
        'even when the edit is obviously correct.',
      'Run again with a renderer that provides the capability this rule needs, or apply the ' +
        'change below yourself.',
      { unverifiedEdits: [...codemod.edits] },
    );
  }

  // 4. Apply, and ask the three questions.
  let repaired: string;
  try {
    repaired = applyEdits(context.html, codemod.edits);
  } catch (error) {
    return flag(
      finding,
      'verification-failed',
      `The edits could not be applied: ${error instanceof Error ? error.message : String(error)}`,
      'Look at the generated change and decide whether it is right.',
      { unverifiedEdits: [...codemod.edits] },
    );
  }

  // Every implemented rule, not only the target, to answer the second question honestly.
  // Cheaper answers exist and all of them amount to assuming the edit was local, which is the
  // assumption being tested.
  const after = await context.evaluate(repaired, IMPLEMENTED_RULES);
  const afterOutcomes = outcomesFor(after, actRuleId);

  // The target closed only if no engine that could see it still reports a failure.
  const targetClosed = ![...afterOutcomes.values()].includes('failed');

  const regressions = regressionsBetween(before, after);

  const idempotent = isIdempotent(
    context.html,
    codemod.edits,
    (text) => runCodemod({ html: text, file: context.file, actRuleId }).edits,
  );

  const verification: Verification = {
    targetClosed,
    noNewViolations: regressions.length === 0,
    idempotent,
    enginesRun: [...afterOutcomes.keys()].filter((e): e is Verification['enginesRun'][number] =>
      before.some((r) => r.engine === e),
    ),
    outcomesAfter: [...afterOutcomes.entries()]
      .filter(([, outcome]) => outcome !== null && outcome !== 'unsupported' && outcome !== 'error')
      .map(([engine, outcome]) => ({
        engine: engine as VerifiedFix['verification']['outcomesAfter'][number]['engine'],
        actRuleId,
        outcome: outcome as Outcome,
      })),
    regressions,
    durationMs: Date.now() - started,
  };

  if (!verification.targetClosed || !verification.noNewViolations || !verification.idempotent) {
    const why = [
      verification.targetClosed ? null : 'the rule it targeted still fails',
      verification.noNewViolations
        ? null
        : 'after the edit there were new failures, or an engine stopped answering, for ' +
          regressions.map((r) => `${r.actRuleId} (${r.engine})`).join(', '),
      verification.idempotent ? null : 'applying it twice is not the same as applying it once',
    ].filter((s): s is string => s !== null);
    return flag(
      finding,
      'verification-failed',
      `Marlo generated a fix and verification did not confirm it: ${why.join(', and ')}. It has ` +
        'not been applied.',
      'Read the change below. It is included so you can judge it, not because Marlo thinks it ' +
        'is right.',
      { unverifiedEdits: [...codemod.edits], failedVerification: verification },
    );
  }

  const ranges = codemod.edits.map((edit) => ({
    file: edit.file,
    start: edit.start,
    end: edit.start + edit.after.length,
    line: 1,
    column: 1,
  }));

  const fix: VerifiedFix = {
    kind: 'fixed',
    finding,
    actRuleId,
    successCriteria: [...finding.successCriteria],
    edits: [...codemod.edits] as [Edit, ...Edit[]],
    verification,
    thresholdEvidence: {
      strictPrecision: threshold.strictPrecision,
      strictRecall: threshold.strictRecall,
      threshold: threshold.threshold,
      sampleSize: threshold.sampleSize,
    },
    ranges: ranges,
    summary: codemod.edits[0]?.rationale ?? 'A mechanical change, verified.',
    howToReject:
      `Revert this change, or add ${actRuleId} to marlo.config.json under never to stop Marlo ` +
      'offering it again.',
  };
  return fix;
}

/** The repaired text, for a caller that wants to write it. Null when nothing was fixed. */
export function repairedText(html: string, repairs: readonly Repair[]): string | null {
  const edits = repairs.flatMap((r) => (r.kind === 'fixed' ? r.edits : []));
  return edits.length === 0 ? null : applyEdits(html, edits);
}
