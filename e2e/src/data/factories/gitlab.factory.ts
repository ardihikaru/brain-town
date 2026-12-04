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
  /** The project: the last segment of path_with_namespace (GitLab sends no project.path). */
  project: string;
  /** Subgroups between the group and the project: path_with_namespace is `group/sub1/.../project`. */
  subgroups?: string[];
  visibilityLevel: GitlabVisibility;
  /** The GitLab instance the project lives on (hostname of web_url); defaults to gitlab.example.com. */
  host?: string;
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

function namespacePath(scope: GitlabScope): string {
  return [scope.group, ...(scope.subgroups ?? [])].join('/');
}

function projectPart(scope: GitlabScope): GitlabPayload {
  const pathWithNamespace = `${namespacePath(scope)}/${scope.project}`;
  const host = scope.host ?? 'gitlab.example.com';
  const webUrl = `https://${host}/${pathWithNamespace}`;
  const sshUrl = `git@${host}:${pathWithNamespace}.git`;
  const httpUrl = `${webUrl}.git`;
  return {
    id: number(),
    name: scope.project,
    description: 'A project made by the E2E suite.',
    web_url: webUrl,
    avatar_url: null,
    git_ssh_url: sshUrl,
    git_http_url: httpUrl,
    namespace: scope.group,
    visibility_level: scope.visibilityLevel,
    path_with_namespace: pathWithNamespace,
    default_branch: 'main',
    ci_config_path: null,
    homepage: webUrl,
    url: sshUrl,
    ssh_url: sshUrl,
    http_url: httpUrl,
  };
}

function repositoryPart(scope: GitlabScope): GitlabPayload {
  const project = projectPart(scope);
  return {
    name: scope.project,
    url: project.ssh_url,
    description: project.description,
    homepage: project.homepage,
    git_http_url: project.git_http_url,
    git_ssh_url: project.git_ssh_url,
    visibility_level: scope.visibilityLevel,
  };
}

function commitPart(scope: GitlabScope, message: string = uniqueId('commit')): GitlabPayload {
  const id = sha();
  const author = buildGitlabUsername();
  return {
    id,
    message,
    title: message,
    timestamp: new Date().toISOString(),
    url: `https://gitlab.example.com/${namespacePath(scope)}/${scope.project}/-/commit/${id}`,
    author: { name: author, email: `${author}@users.example` },
  };
}

function userPart(username: string): GitlabPayload {
  return {
    id: number(),
    name: username,
    username,
    avatar_url: 'https://gitlab.example.com/uploads/-/system/user/avatar/1/avatar.png',
    email: `${username}@users.example`,
  };
}

export function buildGitlabUsername(): string {
  return uniqueId('dev');
}

/** A project or group access token bot, as GitLab names it: `project_<id>_bot_<hex>` (there is no `bot` flag). */
export function buildGitlabBotUsername(): string {
  const hex = Array.from({ length: 10 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
  return `project_${number()}_bot_${hex}`;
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
  /** total_commits_count when it differs from the listed commits (GitLab lists at most 20). */
  totalCommits?: number;
}

function pushedBy(username: string): GitlabPayload {
  return {
    user_id: number(),
    user_name: username,
    user_username: username,
    user_email: `${username}@users.example`,
    user_avatar: 'https://gitlab.example.com/uploads/-/system/user/avatar/1/avatar.png',
  };
}

/** `Push Hook`. `total_commits_count` drives repo.pushed; zero commits and no create/delete is ignored. */
export function buildPush(scope: GitlabScope, options: PushOptions = {}): GitlabPayload {
  const kind = options.kind ?? 'push';
  const commits = kind === 'push' ? (options.commits ?? 1) : (options.commits ?? 0);
  const branch = options.branch ?? 'main';
  const project = projectPart(scope);
  const after = kind === 'deleted' ? ZERO_SHA : sha();
  return {
    object_kind: 'push',
    event_name: 'push',
    before: kind === 'created' ? ZERO_SHA : sha(),
    after,
    ref: `refs/heads/${branch}`,
    ref_protected: false,
    checkout_sha: kind === 'deleted' ? null : after,
    message: null,
    ...pushedBy(buildGitlabUsername()),
    project_id: project.id,
    project,
    commits: Array.from({ length: commits }, () => ({
      ...commitPart(scope),
      added: [],
      modified: ['README.md'],
      removed: [],
    })),
    total_commits_count: options.totalCommits ?? commits,
    push_options: {},
    repository: repositoryPart(scope),
  };
}

/**
 * GitLab's own "Test > Push events" sample (docs.gitlab.com webhook_events): two commits listed, a total of four,
 * on master, and a project object with no `path`.
 */
export function buildDocumentedPushSample(scope: GitlabScope): GitlabPayload {
  return buildPush(scope, { commits: 2, branch: 'master', totalCommits: 4 });
}

/** `Tag Push Hook`: `created` (before all-zero) or `deleted` (after all-zero). */
export function buildTagPush(scope: GitlabScope, tag: string, kind: 'created' | 'deleted' = 'created'): GitlabPayload {
  const project = projectPart(scope);
  const after = kind === 'deleted' ? ZERO_SHA : sha();
  return {
    object_kind: 'tag_push',
    event_name: 'tag_push',
    before: kind === 'created' ? ZERO_SHA : sha(),
    after,
    ref: `refs/tags/${tag}`,
    ref_protected: true,
    checkout_sha: kind === 'deleted' ? null : after,
    message: `Release ${tag}`,
    ...pushedBy(buildGitlabUsername()),
    project_id: project.id,
    project,
    commits: [],
    total_commits_count: 0,
    push_options: {},
    repository: repositoryPart(scope),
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

function projectId(project: GitlabPayload): unknown {
  return project.id;
}

/** `Issue Hook`. `action` is open, reopen, close or update; set `assignees` for an assignment update. */
export function buildIssueHook(
  scope: GitlabScope,
  action: 'open' | 'reopen' | 'close' | 'update',
  issue: GitlabIssue = buildGitlabIssue(),
  options: { assignees?: string[] } = {},
): GitlabPayload {
  const assignees = (options.assignees ?? []).map((name) => userPart(name));
  const project = projectPart(scope);
  const now = new Date().toISOString();
  const labels = issue.labels.map((l) => ({
    id: number(),
    title: l.title,
    color: l.color,
    project_id: projectId(project),
    created_at: now,
    updated_at: now,
    template: false,
    description: null,
    type: 'ProjectLabel',
    group_id: null,
  }));
  return {
    object_kind: 'issue',
    event_type: issue.confidential ? 'confidential_issue' : 'issue',
    user: userPart(buildGitlabUsername()),
    project,
    object_attributes: {
      id: number(),
      iid: issue.iid,
      title: issue.title,
      description: issue.description,
      state: action === 'close' ? 'closed' : 'opened',
      action,
      confidential: issue.confidential,
      type: 'Issue',
      url: `${String(project.web_url)}/-/issues/${issue.iid}`,
      labels,
    },
    repository: repositoryPart(scope),
    assignees,
    labels,
    changes: options.assignees ? { assignees: { previous: [], current: assignees } } : {},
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
  options: { username?: string; changes?: GitlabPayload } = {},
): GitlabPayload {
  const project = projectPart(scope);
  const user = userPart(options.username ?? buildGitlabUsername());
  const now = new Date().toISOString();
  return {
    object_kind: 'merge_request',
    event_type: 'merge_request',
    user,
    project,
    object_attributes: {
      id: number(),
      iid: mr.iid,
      title: mr.title,
      description: mr.description,
      draft: mr.draft,
      state: action === 'merge' ? 'merged' : action === 'close' ? 'closed' : 'opened',
      action,
      source_branch: 'feature',
      target_branch: 'main',
      url: `${String(project.web_url)}/-/merge_requests/${mr.iid}`,
      author_id: user.id,
      created_at: now,
      updated_at: now,
      merge_status: 'can_be_merged',
      labels: [],
    },
    labels: [],
    changes: options.changes ?? {},
    assignees: [],
    reviewers: [],
  };
}

/** `Note Hook` on an Issue or a MergeRequest. The text is unique so tests can prove it is never stored. */
export function buildNoteHook(
  scope: GitlabScope,
  noteable: 'Issue' | 'MergeRequest' | 'Commit',
  iid: number,
  options: { text?: string; username?: string; confidential?: boolean } = {},
): GitlabPayload {
  const project = projectPart(scope);
  const user = userPart(options.username ?? buildGitlabUsername());
  const confidential = options.confidential ?? false;
  const parent =
    noteable === 'Issue'
      ? {
          issue: {
            id: number(),
            iid,
            title: uniqueId('issue'),
            description: 'Steps to reproduce are in the description.',
            state: 'opened',
            labels: [],
            confidential,
          },
        }
      : noteable === 'MergeRequest'
        ? {
            merge_request: {
              id: number(),
              iid,
              title: uniqueId('mr'),
              description: 'Small fix.',
              state: 'opened',
              source_branch: 'feature',
              target_branch: 'main',
              draft: false,
              work_in_progress: false,
            },
          }
        : { commit: commitPart(scope) };
  const now = new Date().toISOString();
  return {
    object_kind: 'note',
    event_type: confidential ? 'confidential_note' : 'note',
    user,
    project_id: project.id,
    project,
    repository: repositoryPart(scope),
    object_attributes: {
      id: number(),
      note: options.text ?? uniqueId('comment'),
      noteable_type: noteable,
      author_id: user.id,
      created_at: now,
      updated_at: now,
      project_id: project.id,
      noteable_id: number(),
      system: false,
      internal: confidential,
      action: 'create',
      url: `${String(project.web_url)}/-/issues/${iid}#note_1`,
    },
    ...parent,
  };
}

/** `Pipeline Hook` with `jobs` builds, `failed` of them failed. `merge_request` is null unless `mr` is given. */
export function buildPipelineHook(
  scope: GitlabScope,
  status: 'success' | 'failed' | 'canceled' | 'running',
  options: { runId?: number; jobs?: number; failed?: number; mr?: number } = {},
): GitlabPayload {
  const jobs = options.jobs ?? 3;
  const failed = options.failed ?? (status === 'failed' ? 1 : 0);
  const project = projectPart(scope);
  const user = userPart(buildGitlabUsername());
  const commit = commitPart(scope);
  const now = new Date().toISOString();
  const finished = status === 'running' ? null : now;
  return {
    object_kind: 'pipeline',
    object_attributes: {
      id: options.runId ?? number(),
      iid: number(),
      name: uniqueId('pipeline'),
      ref: 'main',
      tag: false,
      sha: commit.id,
      before_sha: sha(),
      source: 'push',
      status,
      detailed_status: status,
      stages: ['build', 'test'],
      created_at: now,
      finished_at: finished,
      duration: finished ? 60 : null,
      queued_duration: 2,
      url: `${String(project.web_url)}/-/pipelines/${options.runId ?? 1}`,
    },
    merge_request: options.mr
      ? {
          id: number(),
          iid: options.mr,
          title: uniqueId('mr'),
          source_branch: 'feature',
          source_project_id: project.id,
          target_branch: 'main',
          target_project_id: project.id,
          state: 'opened',
          merge_status: 'can_be_merged',
          detailed_merge_status: 'mergeable',
          url: `${String(project.web_url)}/-/merge_requests/${options.mr}`,
        }
      : null,
    user,
    project,
    commit,
    builds: Array.from({ length: jobs }, (_, i) => {
      const jobStatus = i < failed ? 'failed' : status === 'success' ? 'success' : 'canceled';
      return {
        id: number(),
        stage: 'test',
        name: `job-${i}`,
        status: jobStatus,
        created_at: now,
        started_at: now,
        finished_at: finished,
        duration: finished ? 30 : null,
        queued_duration: 1,
        failure_reason: jobStatus === 'failed' ? 'script_failure' : null,
        when: 'on_success',
        manual: false,
        allow_failure: false,
        user,
        runner: null,
        artifacts_file: { filename: null, size: null },
        environment: null,
      };
    }),
    bridges: [],
  };
}

/** The same payload with the project's `path_with_namespace` removed (GitLab never sends `path`, so none is left). */
export function withoutPathWithNamespace(payload: GitlabPayload): GitlabPayload {
  const project = { ...(payload.project as Record<string, unknown>) };
  delete project.path_with_namespace;
  return { ...payload, project };
}

/** The project object's id, as GitLab sent it (the number data.gitlab.projectId must equal). */
export function projectIdOf(payload: GitlabPayload): number {
  return (payload.project as { id: number }).id;
}

/** The same payload with one field removed from the project object. */
export function withoutProjectField(payload: GitlabPayload, field: 'id' | 'web_url'): GitlabPayload {
  const project = { ...(payload.project as Record<string, unknown>) };
  delete project[field];
  return { ...payload, project };
}

/** `changes` of a Merge Request Hook `update` that takes a merge request out of draft. */
export function draftToReadyChanges(): GitlabPayload {
  return { draft: { previous: true, current: false } };
}
