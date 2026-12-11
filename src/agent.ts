// Rule-based detection of pull requests written by AI coding agents.

export type Group = 'agent' | 'likely-agent' | 'human' | 'human-pre2022' | 'dependency-bot';

export interface AgentRules {
  agentBots: string[];
  dependencyBots: string[];
  branchPrefixes: string[];
  trailerPatterns: string[];
  bodyPatterns: string[];
  commitAuthorEmails: string[];
}

export interface PrIdentity {
  authorLogin: string;
  headRef: string;
  body: string;
  mergedAt: string;
  commitMessages: string[];
  commitAuthorEmails: string[];
}

export interface AgentVerdict {
  group: Group;
  agent: string | null;
  evidence: string[];
}

const AGENT_NAMES: [RegExp, string][] = [
  [/claude/i, 'claude'],
  [/copilot/i, 'copilot'],
  [/cursor/i, 'cursor'],
  [/devin/i, 'devin'],
  [/codex|openai/i, 'codex'],
  [/jules|gemini/i, 'jules'],
  [/openhands/i, 'openhands'],
  [/sweep/i, 'sweep'],
];

function agentName(text: string): string {
  for (const [re, name] of AGENT_NAMES) if (re.test(text)) return name;
  return 'other';
}

export function detectAgent(pr: PrIdentity, rules: AgentRules, controlBefore: string): AgentVerdict {
  const login = pr.authorLogin.toLowerCase();
  if (rules.dependencyBots.some((b) => b.toLowerCase() === login)) {
    return { group: 'dependency-bot', agent: null, evidence: [`author ${pr.authorLogin}`] };
  }

  const strong: string[] = [];
  const weak: string[] = [];
  let agent: string | null = null;
  const found = (list: string[], text: string, label: string) => {
    list.push(label);
    agent ??= agentName(text);
  };

  if (rules.agentBots.some((b) => b.toLowerCase() === login)) found(strong, pr.authorLogin, `author ${pr.authorLogin}`);

  const trailers = rules.trailerPatterns.map((p) => new RegExp(p, 'im'));
  for (const msg of pr.commitMessages) {
    for (const re of trailers) {
      const m = msg.match(re);
      if (m) {
        found(strong, m[0], `commit trailer "${m[0].trim()}"`);
        break;
      }
    }
  }

  const emails = rules.commitAuthorEmails.map((e) => e.toLowerCase());
  for (const email of pr.commitAuthorEmails) {
    if (emails.includes(email.toLowerCase())) found(strong, email, `commit author ${email}`);
  }

  for (const p of rules.bodyPatterns) {
    const m = pr.body.match(new RegExp(p, 'im'));
    if (m) found(strong, m[0], `PR body "${m[0].trim()}"`);
  }

  const ref = pr.headRef.toLowerCase();
  const prefix = rules.branchPrefixes.find((p) => ref.startsWith(p.toLowerCase()));
  if (prefix) found(weak, prefix, `branch ${pr.headRef}`);

  const evidence = [...new Set([...strong, ...weak])];
  if (pr.mergedAt < controlBefore) {
    // Before the control date nothing can be a modern coding agent; keep evidence for transparency.
    return { group: 'human-pre2022', agent: null, evidence };
  }
  if (strong.length > 0) return { group: 'agent', agent, evidence };
  if (weak.length > 0) return { group: 'likely-agent', agent, evidence };
  return { group: 'human', agent: null, evidence };
}
