// Deterministic features of check findings, one CSV row per finding, for a later classical ranking model (e.g.
// gradient boosting trained on human labels from the polygon). The gate itself never uses a model: features only
// order findings and pick the weekly review sample. Columns are stable; add new ones at the end.
import type { Finding } from './evidence.ts';
import type { PrFile } from './signals.ts';
import { reasonIsSpecific, strengthLoss } from './weakening.ts';
import { splitPatch } from './signals.ts';
import { trailer, TRAILERS } from './evidence.ts';

const TEST = /(^|\/)(__tests__\/.*|[^/]*\.(test|spec))\.[cm]?[jt]sx?$/;
const CODE = /\.(?:[cm]?[jt]sx?)$/;

export const FEATURE_COLUMNS = [
  'path',
  'rule',
  'severity',
  'file_additions',
  'file_deletions',
  'strength_loss',
  'expect_removed',
  'expect_added',
  'pr_test_files',
  'pr_code_files',
  'pr_code_changed_same_dir',
  'trailer_test_removed',
  'trailer_test_changed',
  'trailer_test_disabled',
  'trailer_specific',
] as const;

const csv = (v: string | number | boolean) => {
  const s = String(typeof v === 'boolean' ? Number(v) : v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function featureRows(findings: Finding[], files: PrFile[], declarations: string[]): string[][] {
  const tests = files.filter((f) => TEST.test(f.filename));
  const code = files.filter((f) => CODE.test(f.filename) && !TEST.test(f.filename));
  const reasons = [TRAILERS.testRemoved, TRAILERS.testChanged, TRAILERS.testDisabled].map((t) => trailer(declarations, t));
  return findings.map((f) => {
    const file = files.find((x) => x.filename === f.path);
    const { removed, added } = file?.patch ? splitPatch(file.patch) : { removed: [], added: [] };
    const dir = f.path.split('/').slice(0, -1).join('/');
    const expects = (ls: string[]) => ls.filter((l) => /\b(expect|assert)\b/.test(l)).length;
    return [
      f.path,
      f.rule,
      f.severity,
      String(file?.additions ?? 0),
      String(file?.deletions ?? 0),
      String(strengthLoss(removed, added)),
      String(expects(removed)),
      String(expects(added)),
      String(tests.length),
      String(code.length),
      String(code.some((c) => c.filename.startsWith(`${dir}/`) || dir === '')),
      String(reasons[0] !== null),
      String(reasons[1] !== null),
      String(reasons[2] !== null),
      String(reasons.some((r) => r !== null && reasonIsSpecific(r))),
    ].map((v) => csv(v === 'true' ? 1 : v === 'false' ? 0 : v));
  });
}

export function featuresCsv(findings: Finding[], files: PrFile[], declarations: string[]): string {
  return [FEATURE_COLUMNS.join(','), ...featureRows(findings, files, declarations).map((r) => r.join(','))].join('\n');
}
