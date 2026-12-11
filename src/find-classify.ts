// Size and owner classification for find.ts (heuristic).
export interface Repo {
  full_name: string;
  html_url: string;
  stargazers_count: number;
  fork: boolean;
  archived: boolean;
  pushed_at: string;
  default_branch: string;
  description: string | null;
  homepage: string | null;
  owner: { login: string; type: 'User' | 'Organization' };
}
export interface Org {
  login: string;
  name: string | null;
  blog: string | null;
  is_verified?: boolean;
  public_repos: number;
  followers: number;
  description: string | null;
}

export type Size = 'small' | 'medium' | 'large';
export type Owner = 'individual' | 'company' | 'organisation-with-site' | 'community-organisation';

export function sizeOf(stars: number): Size {
  return stars < 500 ? 'small' : stars < 5000 ? 'medium' : 'large';
}

const COMPANY_WORDS = /\b(inc|ltd|llc|gmbh|s\.r\.o|a\.s|corp|company|labs|technologies|software|studio|agency|cloud|saas|platform)\b/i;

export function ownerOf(repo: Repo, org: Org | null): { owner: Owner; why: string } {
  if (repo.owner.type === 'User') return { owner: 'individual', why: 'personal account' };
  if (!org) return { owner: 'community-organisation', why: 'organisation, no details' };
  if (org.is_verified) return { owner: 'company', why: 'verified domain' };
  const blog = (org.blog ?? '').trim();
  const text = `${org.name ?? ''} ${org.description ?? ''}`;
  if (COMPANY_WORDS.test(text)) return { owner: 'company', why: `name/description: "${text.trim().slice(0, 60)}"` };
  if (blog && !/github\.io|github\.com/.test(blog)) return { owner: 'organisation-with-site', why: blog };
  return { owner: 'community-organisation', why: 'organisation without own site' };
}

