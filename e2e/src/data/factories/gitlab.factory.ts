import { uniqueId } from '@utils/unique';

/**
 * GitLab project webhook payloads, shaped like GitLab's own (fields the town does not read are kept so the
 * "payload is never stored" claims are tested against realistic bodies). Every call gets a unique group and project.
 * Contract: docs/integrations/gitlab.md.
 */
export type GitlabPayload = Record<string, unknown>;

/** GitLab's visibility_level: 0 private, 10 internal, 20 public. */
export type GitlabVisibility = 0 | 10 | 20;

export interface GitlabScope {
  /** The group (or username); the first segment of path_with_namespace. */
  group: string;
  /** project.path */
  project: string;
  visibilityLevel: GitlabVisibility;
}

export const ZERO_SHA = '0000000000000000000000000000000000000000';

export function buildGitlabScope(overrides: Partial<GitlabScope> = {}): GitlabScope {
  return { group: uniqueId('group'), project: uniqueId('project'), visibilityLevel: 20, ...overrides };
}

function number(): number {
  return Math.floor(Math.random() * 9000) + 100;
}

function sha(): string {
  return Array.from({ length: 40 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
}

function projectPart(scope: GitlabScope): GitlabPayload {
  return {
    id: number(),
    name: scope.project,
    path: scope.project,
    path_with_namespace: `${scope.group}/${scope.project}`,
    namespace: scope.group,
    visibility_level: scope.visibilityLevel,
    web_url: `https://gitlab.example.com/${scope.group}/${scope.project}`,
  };
}

function userPart(username: string): GitlabPayload {
  return { id: number(), name: username, username, email: `${username}@users.example` };
}

export function buildGitlabUsername(): string {
  return uniqueId('dev');
}

/** The same payload with the project's visibility_level removed (the town must treat it as hidden). */
export function withoutVisibility(payload: GitlabPayload): GitlabPayload {
  const project = { ...(payload.project as Record<string, unknown>) };
  delete project.visibility_level;
  return { ...payload, project };
}

export interface PushOptions {
  commits?: number;
  branch?: string;
  /** `created` (before all-zero), `deleted` (after all-zero) or a normal push. */
  kind?: 'push' | 'created' | 'deleted';
}

/** `Push Hook`. `total_commits_count` drives repo.pushed; zero commits and no create/delete is ignored. */
export function buildPush(scope: GitlabScope, options: PushOptions = {}): GitlabPayload {
  const kind = options.kind ?? 'push';
  const commits = kind === 'push' ? (options.commits ?? 1) : (options.commits ?? 0);
  const branch = options.branch ?? 'main';
  const username = buildGitlabUsername();
  return {
    object_kind: 'push',
    event_name: 'push',
    before: kind === 'created' ? ZERO_SHA : sha(),
    after: kind === 'deleted' ? ZERO_SHA : sha(),
    ref: `refs/heads/${branch}`,
    user_username: username,
    total_commits_count: commits,
    commits: Array.from({ length: commits }, () => ({ id: sha(), message: uniqueId('commit') })),
    project: projectPart(scope),
    repository: { name: scope.project },
  };
}

/** `Tag Push Hook`: `created` (before all-zero) or `deleted` (after all-zero). */
export function buildTagPush(scope: GitlabScope, tag: string, kind: 'created' | 'deleted' = 'created'): GitlabPayload {
  return {
    object_kind: 'tag_push',
    event_name: 'tag_push',
    before: kind === 'created' ? ZERO_SHA : sha(),
    after: kind === 'deleted' ? ZERO_SHA : sha(),
    ref: `refs/tags/${tag}`,
    user_username: buildGitlabUsername(),
    total_commits_count: 0,
    project: projectPart(scope),
  };
}

export interface GitlabIssue {
  iid: number;
  title: string;
  description: string;
  labels: { title: string; color: string }[];
  confidential: boolean;
}

export function buildGitlabIssue(overrides: Partial<GitlabIssue> = {}): GitlabIssue {
  return {
    iid: number(),
    title: uniqueId('issue'),
    description: 'Steps to reproduce are in the description.',
    labels: [{ title: 'bug', color: '#d73a4a' }],
    confidential: false,
    ...overrides,
  };
}

/** `Issue Hook`. `action` is open, reopen, close or update; set `assignees` for an assignment update. */
export function buildIssueHook(
  scope: GitlabScope,
  action: 'open' | 'reopen' | 'close' | 'update',
  issue: GitlabIssue = buildGitlabIssue(),
  options: { assignees?: string[] } = {},
): GitlabPayload {
  const assignees = (options.assignees ?? []).map((name) => userPart(name));
  return {
    object_kind: 'issue',
    event_type: issue.confidential ? 'confidential_issue' : 'issue',
    user: userPart(buildGitlabUsername()),
    project: projectPart(scope),
    object_attributes: {
      id: number(),
      iid: issue.iid,
      title: issue.title,
      description: issue.description,
      state: action === 'close' ? 'closed' : 'opened',
      action,
      confidential: issue.confidential,
    },
    labels: issue.labels.map((l) => ({ id: number(), title: l.title, color: l.color })),
    ...(options.assignees ? { assignees, changes: { assignees: { previous: [], current: assignees } } } : {}),
  };
}

export interface GitlabMergeRequest {
  iid: number;
  title: string;
  description: string;
  draft: boolean;
}

export function buildGitlabMergeRequest(overrides: Partial<GitlabMergeRequest> = {}): GitlabMergeRequest {
  return { iid: number(), title: uniqueId('mr'), description: 'Small fix.', draft: false, ...overrides };
}

/** `Merge Request Hook`: action open, reopen, merge, close, approval, approved, unapproval, update… */
export function buildMergeRequestHook(
  scope: GitlabScope,
  action: string,
  mr: GitlabMergeRequest = buildGitlabMergeRequest(),
  options: { username?: string } = {},
): GitlabPayload {
  return {
    object_kind: 'merge_request',
    event_type: 'merge_request',
    user: userPart(options.username ?? buildGitlabUsername()),
    project: projectPart(scope),
    object_attributes: {
      id: number(),
      iid: mr.iid,
      title: mr.title,
      description: mr.description,
      draft: mr.draft,
      state: action === 'merge' ? 'merged' : action === 'close' ? 'closed' : 'opened',
      action,
    },
  };
}

/** `Note Hook` on an Issue or a MergeRequest. The text is unique so tests can prove it is never stored. */
export function buildNoteHook(
  scope: GitlabScope,
  noteable: 'Issue' | 'MergeRequest' | 'Commit',
  iid: number,
  options: { text?: string; username?: string; confidential?: boolean } = {},
): GitlabPayload {
  const parent =
    noteable === 'Issue'
      ? { issue: { iid, title: uniqueId('issue'), confidential: options.confidential ?? false } }
      : noteable === 'MergeRequest'
        ? { merge_request: { iid, title: uniqueId('mr') } }
        : { commit: { id: sha(), message: uniqueId('commit') } };
  return {
    object_kind: 'note',
    event_type: options.confidential ? 'confidential_note' : 'note',
    user: userPart(options.username ?? buildGitlabUsername()),
    project: projectPart(scope),
    object_attributes: {
      id: number(),
      note: options.text ?? uniqueId('comment'),
      noteable_type: noteable,
      action: 'create',
    },
    ...parent,
  };
}

/** `Pipeline Hook` with `jobs` builds, `failed` of them failed. */
export function buildPipelineHook(
  scope: GitlabScope,
  status: 'success' | 'failed' | 'canceled' | 'running',
  options: { runId?: number; jobs?: number; failed?: number; mr?: number } = {},
): GitlabPayload {
  const jobs = options.jobs ?? 3;
  const failed = options.failed ?? (status === 'failed' ? 1 : 0);
  return {
    object_kind: 'pipeline',
    user: userPart(buildGitlabUsername()),
    project: projectPart(scope),
    object_attributes: { id: options.runId ?? number(), status, ref: 'main', name: uniqueId('pipeline') },
    ...(options.mr ? { merge_request: { iid: options.mr } } : {}),
    builds: Array.from({ length: jobs }, (_, i) => ({
      id: number(),
      name: `job-${i}`,
      status: i < failed ? 'failed' : status === 'success' ? 'success' : 'canceled',
    })),
  };
}
