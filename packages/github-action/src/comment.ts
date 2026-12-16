import { readFileSync } from 'node:fs';
import { COMMENT_MARKER } from '@querybudget/core';
import type { Env } from './toolkit.js';

export interface PullRequestRef {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
}

/** The pull request this run belongs to, from the event payload. */
export function pullRequestFromEvent(env: Env): PullRequestRef | null {
  const repository = env.GITHUB_REPOSITORY ?? '';
  const eventPath = env.GITHUB_EVENT_PATH;
  const [owner, repo] = repository.split('/');
  if (owner === undefined || repo === undefined || eventPath === undefined || eventPath === '')
    return null;
  try {
    const event = JSON.parse(readFileSync(eventPath, 'utf8')) as {
      pull_request?: { number?: unknown };
      number?: unknown;
    };
    const number = event.pull_request?.number ?? null;
    return typeof number === 'number' ? { owner, repo, number } : null;
  } catch {
    return null;
  }
}

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export interface CommentResult {
  readonly action: 'created' | 'updated';
  readonly url: string | null;
}

export class CommentError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/**
 * Create or update the single QueryBudget comment (found by its hidden
 * marker) on a pull request. Needs `pull-requests: write`.
 */
export async function upsertComment(
  pr: PullRequestRef,
  body: string,
  options: { token: string; apiUrl: string; fetch: FetchLike },
): Promise<CommentResult> {
  const headers = {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${options.token}`,
    'x-github-api-version': '2022-11-28',
    'content-type': 'application/json',
    'user-agent': 'querybudget-action',
  };
  const base = `${options.apiUrl.replace(/\/$/, '')}/repos/${encodeURIComponent(pr.owner)}/${encodeURIComponent(pr.repo)}`;
  let existing: { id: number } | null = null;
  for (let page = 1; page <= 10 && existing === null; page++) {
    const res = await options.fetch(
      `${base}/issues/${pr.number}/comments?per_page=100&page=${page}`,
      { method: 'GET', headers },
    );
    if (!res.ok) throw new CommentError(`listing comments failed (HTTP ${res.status})`, res.status);
    const comments = (await res.json()) as { id: number; body?: string }[];
    existing = comments.find((c) => c.body?.includes(COMMENT_MARKER) === true) ?? null;
    if (comments.length < 100) break;
  }
  const res =
    existing === null
      ? await options.fetch(`${base}/issues/${pr.number}/comments`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ body }),
        })
      : await options.fetch(`${base}/issues/comments/${existing.id}`, {
          method: 'PATCH',
          headers,
          body: JSON.stringify({ body }),
        });
  if (!res.ok)
    throw new CommentError(
      `${existing === null ? 'creating' : 'updating'} the comment failed (HTTP ${res.status})`,
      res.status,
    );
  const json = (await res.json()) as { html_url?: string };
  return { action: existing === null ? 'created' : 'updated', url: json.html_url ?? null };
}
