// Library entry: the evidence rules and the git diff parser, for tools built on janus-guard (e.g. a test polygon).
export { evaluate, summarise, removedSymbols, trailer, TRAILERS } from './evidence.ts';
export type { Finding, Severity, EvidenceInput } from './evidence.ts';
export { parseGitDiff, changedFiles, commitMessages } from './gitdiff.ts';
export type { PrFile } from './signals.ts';
