import type {
  ConversationMessage,
  ProjectDecision,
  ProjectDecisionStatus,
  ProjectPriority,
  ProjectRecord,
  ProjectStatus,
  ProjectTask,
  ProjectTaskStatus,
  ProjectWorkspaceSnapshot,
  UserMemory,
} from '../types.ts';
import { detectSecretInMemory, normalizeProjectKey } from './memory.ts';

export const VALID_PROJECT_STATUSES: readonly ProjectStatus[] = [
  'active',
  'paused',
  'completed',
  'archived',
];

export const VALID_PROJECT_PRIORITIES: readonly ProjectPriority[] = [
  'low',
  'medium',
  'high',
  'critical',
];

export const VALID_PROJECT_TASK_STATUSES: readonly ProjectTaskStatus[] = [
  'todo',
  'in_progress',
  'blocked',
  'completed',
  'cancelled',
];

export const VALID_PROJECT_DECISION_STATUSES: readonly ProjectDecisionStatus[] = [
  'active',
  'superseded',
  'revised',
  'deprecated',
];

const PROJECT_STATUS_SET = new Set<string>(VALID_PROJECT_STATUSES);
const PROJECT_PRIORITY_SET = new Set<string>(VALID_PROJECT_PRIORITIES);
const TASK_STATUS_SET = new Set<string>(VALID_PROJECT_TASK_STATUSES);
const DECISION_STATUS_SET = new Set<string>(VALID_PROJECT_DECISION_STATUSES);

const RECOGNITION_STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'this',
  'that',
  'project',
  'projects',
  'work',
  'task',
  'tasks',
  'plan',
  'status',
  'update',
  'show',
  'my',
  'our',
  'new',
  'current',
  'active',
  'main',
  'general',
  'management',
  'system',
  'development',
]);

export function normalizeProjectStatus(raw: unknown, fallback: ProjectStatus = 'active'): ProjectStatus {
  const normalized = String(raw ?? '').trim().toLowerCase();
  return PROJECT_STATUS_SET.has(normalized) ? (normalized as ProjectStatus) : fallback;
}

export function normalizeProjectPriority(
  raw: unknown,
  fallback: ProjectPriority = 'medium',
): ProjectPriority {
  const normalized = String(raw ?? '').trim().toLowerCase();
  return PROJECT_PRIORITY_SET.has(normalized) ? (normalized as ProjectPriority) : fallback;
}

export function normalizeTaskStatus(
  raw: unknown,
  fallback: ProjectTaskStatus = 'todo',
): ProjectTaskStatus {
  const normalized = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  if (normalized === 'done' || normalized === 'complete') return 'completed';
  if (normalized === 'pending' || normalized === 'open') return 'todo';
  if (normalized === 'doing' || normalized === 'wip') return 'in_progress';
  return TASK_STATUS_SET.has(normalized) ? (normalized as ProjectTaskStatus) : fallback;
}

export function normalizeDecisionStatus(
  raw: unknown,
  fallback: ProjectDecisionStatus = 'active',
): ProjectDecisionStatus {
  const normalized = String(raw ?? '').trim().toLowerCase();
  if (normalized === 'outdated' || normalized === 'replaced') return 'superseded';
  return DECISION_STATUS_SET.has(normalized) ? (normalized as ProjectDecisionStatus) : fallback;
}

export function normalizeDecisionKey(raw: unknown): string {
  const cleaned = String(raw ?? 'decision')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);
  return cleaned || 'decision';
}

export function deriveProjectKeyFromName(name: string, explicitKey?: string | null): string {
  const candidate = normalizeProjectKey(explicitKey || name);
  return candidate ?? 'project';
}

export function normalizeComparableName(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function assertNoSecretsInText(label: string, keyOrContext: string, text: string): void {
  if (!text.trim()) {
    return;
  }
  const result = detectSecretInMemory(keyOrContext, text);
  if (result.hasSecret) {
    throw new Error(
      `Refused to store sensitive credentials in ${label}. Keep secrets in environment configuration, not project records.`,
    );
  }
}

export interface DuplicateProjectCheckResult {
  isDuplicate: boolean;
  existing?: ProjectRecord;
  reason?: string;
}

export function checkDuplicateProject(
  candidate: { projectKey: string; name: string },
  existingProjects: readonly ProjectRecord[],
): DuplicateProjectCheckResult {
  const cleanKey = deriveProjectKeyFromName(candidate.name, candidate.projectKey);
  const comparableName = normalizeComparableName(candidate.name);

  for (const existing of existingProjects) {
    if (existing.projectKey.toLowerCase() === cleanKey) {
      return {
        isDuplicate: true,
        existing,
        reason: `A project with key "${existing.projectKey}" already exists ("${existing.name}", status: ${existing.status}).`,
      };
    }
    if (comparableName && normalizeComparableName(existing.name) === comparableName) {
      return {
        isDuplicate: true,
        existing,
        reason: `A project named "${existing.name}" already exists (key: "${existing.projectKey}", status: ${existing.status}).`,
      };
    }
  }

  return { isDuplicate: false };
}

export function resolveProjectByKeyOrName(
  query: string,
  projects: readonly ProjectRecord[],
): {
  match: ProjectRecord | null;
  ambiguous: boolean;
  candidates: ProjectRecord[];
} {
  const trimmed = query.trim();
  if (!trimmed) {
    return { match: null, ambiguous: false, candidates: [] };
  }

  const keyNeedle = normalizeProjectKey(trimmed);
  const nameNeedle = normalizeComparableName(trimmed);

  // 1. Exact key match
  const exactKey = projects.find((p) => p.projectKey.toLowerCase() === keyNeedle);
  if (exactKey) {
    return { match: exactKey, ambiguous: false, candidates: [exactKey] };
  }

  // 2. Exact name match
  const exactName = projects.find((p) => normalizeComparableName(p.name) === nameNeedle);
  if (exactName) {
    return { match: exactName, ambiguous: false, candidates: [exactName] };
  }

  // 3. Partial key/name match
  const partialMatches = projects.filter((p) => {
    const pName = normalizeComparableName(p.name);
    const pKeyReadable = p.projectKey.replace(/_/g, ' ');
    return (
      p.projectKey.toLowerCase().includes(keyNeedle ?? '__none__') ||
      pName.includes(nameNeedle) ||
      pKeyReadable.includes(nameNeedle)
    );
  });

  if (partialMatches.length === 1) {
    return { match: partialMatches[0], ambiguous: false, candidates: partialMatches };
  }
  if (partialMatches.length > 1) {
    return { match: null, ambiguous: true, candidates: partialMatches };
  }
  return { match: null, ambiguous: false, candidates: [] };
}

function extractProjectMatchTokens(text: string): string[] {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9\s_]/g, ' ')
    .split(/\s+/)
    .filter((word) => word.length >= 2 && !RECOGNITION_STOP_WORDS.has(word));
  return Array.from(new Set(words));
}

function scoreProjectMatch(text: string, project: ProjectRecord): number {
  const normalizedText = ` ${normalizeComparableName(text)} `;
  const normalizedName = normalizeComparableName(project.name);
  const keyReadable = project.projectKey.replace(/_/g, ' ').toLowerCase();

  if (normalizedName && normalizedName.length >= 3 && normalizedText.includes(` ${normalizedName} `)) {
    return 100;
  }
  if (keyReadable.length >= 2 && normalizedText.includes(` ${keyReadable} `)) {
    return 95;
  }

  const textTokens = new Set(extractProjectMatchTokens(text));
  const projectTokens = Array.from(
    new Set([
      ...extractProjectMatchTokens(project.name),
      ...extractProjectMatchTokens(keyReadable),
    ]),
  );

  if (projectTokens.length === 0) {
    return 0;
  }

  let hits = 0;
  let strongHits = 0;
  for (const token of projectTokens) {
    if (textTokens.has(token)) {
      hits += 1;
      if (token.length >= 3) {
        strongHits += 1;
      }
    }
  }

  if (hits === 0) {
    return 0;
  }

  // Require at least one meaningful token (len >= 3) or exact key token match
  if (strongHits === 0) {
    return 0;
  }

  // If the first distinctive word of the project name matches (e.g. "DMW", "WWCF", "School"), score strongly
  const primaryToken = projectTokens[0];
  const primaryBonus = textTokens.has(primaryToken) && primaryToken.length >= 3 ? 25 : 0;
  return hits * 20 + primaryBonus;
}

export interface ProjectRecognitionResult {
  kind: 'none' | 'matched' | 'ambiguous';
  source?: 'prompt' | 'context' | 'active';
  project?: ProjectRecord;
  candidates: ProjectRecord[];
}

export function recognizeProjectFromContext(
  prompt: string,
  projects: readonly ProjectRecord[],
  recentMessages: readonly ConversationMessage[] = [],
): ProjectRecognitionResult {
  const nonArchived = projects.filter((p) => p.status !== 'archived');
  if (nonArchived.length === 0) {
    return { kind: 'none', candidates: [] };
  }

  const pickFromText = (text: string): {
    status: 'none' | 'matched' | 'ambiguous';
    project?: ProjectRecord;
    candidates: ProjectRecord[];
  } => {
    const scored = nonArchived
      .map((project) => ({ project, score: scoreProjectMatch(text, project) }))
      .filter((entry) => entry.score >= 40)
      .sort((a, b) => b.score - a.score || b.project.updatedAt.localeCompare(a.project.updatedAt));

    if (scored.length === 0) {
      return { status: 'none', candidates: [] };
    }
    if (scored.length === 1) {
      return { status: 'matched', project: scored[0].project, candidates: [scored[0].project] };
    }
    const topScore = scored[0].score;
    const closeMatches = scored
      .filter((entry) => entry.score >= topScore - 15)
      .map((entry) => entry.project);

    if (closeMatches.length === 1) {
      return { status: 'matched', project: closeMatches[0], candidates: closeMatches };
    }
    return { status: 'ambiguous', candidates: closeMatches };
  };

  // 1. Check current prompt first
  const promptMatch = pickFromText(prompt);
  if (promptMatch.status === 'matched' && promptMatch.project) {
    return {
      kind: 'matched',
      source: 'prompt',
      project: promptMatch.project,
      candidates: promptMatch.candidates,
    };
  }
  if (promptMatch.status === 'ambiguous') {
    return {
      kind: 'ambiguous',
      source: 'prompt',
      candidates: promptMatch.candidates,
    };
  }

  // 2. Check active workspace before older conversation chatter
  const activeProject = nonArchived.find((p) => p.isActive);
  if (activeProject) {
    return {
      kind: 'matched',
      source: 'active',
      project: activeProject,
      candidates: [activeProject],
    };
  }

  // 3. Fall back to recent conversation messages (last 4)
  const recentText = recentMessages
    .slice(-4)
    .map((m) => m.content)
    .join(' ');
  if (recentText.trim()) {
    const contextMatch = pickFromText(recentText);
    if (contextMatch.status === 'matched' && contextMatch.project) {
      return {
        kind: 'matched',
        source: 'context',
        project: contextMatch.project,
        candidates: contextMatch.candidates,
      };
    }
    if (contextMatch.status === 'ambiguous') {
      return {
        kind: 'ambiguous',
        source: 'context',
        candidates: contextMatch.candidates,
      };
    }
  }

  return { kind: 'none', candidates: [] };
}

export interface DecisionConflictResult {
  status: 'clear' | 'duplicate' | 'conflict';
  existing?: ProjectDecision;
  reason?: string;
}

export function inspectProjectDecisionCandidate(
  candidate: {
    decisionKey: string;
    title: string;
    summary: string;
    confirmSupersede?: boolean;
  },
  existingDecisions: readonly ProjectDecision[],
): DecisionConflictResult {
  const cleanKey = normalizeDecisionKey(candidate.decisionKey);
  const comparableSummary = normalizeComparableName(candidate.summary);
  const activeDecisions = existingDecisions.filter((d) => d.status === 'active');

  const sameKey = existingDecisions.find((d) => d.decisionKey.toLowerCase() === cleanKey);
  if (sameKey && sameKey.status === 'active') {
    if (normalizeComparableName(sameKey.summary) === comparableSummary) {
      return {
        status: 'duplicate',
        existing: sameKey,
        reason: `Decision "${sameKey.decisionKey}" is already recorded as active with identical details.`,
      };
    }
    if (!candidate.confirmSupersede) {
      return {
        status: 'conflict',
        existing: sameKey,
        reason: `An active decision "${sameKey.decisionKey}" already exists ("${sameKey.summary}"). Ask Sir whether to supersede it or keep both.`,
      };
    }
  }

  if (!candidate.confirmSupersede) {
    const candidateTokens = new Set(
      extractProjectMatchTokens(`${candidate.title} ${candidate.summary}`),
    );
    for (const existing of activeDecisions) {
      if (existing.decisionKey.toLowerCase() === cleanKey) {
        continue;
      }
      const existingTokens = extractProjectMatchTokens(`${existing.title} ${existing.summary}`);
      let overlap = 0;
      for (const token of existingTokens) {
        if (candidateTokens.has(token)) {
          overlap += 1;
        }
      }
      if (overlap >= 3 && existingTokens.length > 0) {
        return {
          status: 'conflict',
          existing,
          reason: `This may conflict with or update active decision "${existing.decisionKey}" ("${existing.summary}"). Ask Sir to confirm before superseding.`,
        };
      }
    }
  }

  return { status: 'clear' };
}

export function detectTaskDependencyCycle(
  taskId: string,
  dependsOnTaskId: string,
  projectTasks: readonly ProjectTask[],
): boolean {
  if (taskId === dependsOnTaskId) {
    return true;
  }
  const byId = new Map(projectTasks.map((t) => [t.id, t]));
  const visited = new Set<string>([taskId]);
  let current: string | null | undefined = dependsOnTaskId;

  while (current) {
    if (visited.has(current)) {
      return true;
    }
    visited.add(current);
    current = byId.get(current)?.dependsOnTaskId ?? null;
  }
  return false;
}

export function formatProjectsList(projects: readonly ProjectRecord[]): string {
  const activeOrPaused = projects.filter((p) => p.status !== 'archived');
  const archivedCount = projects.length - activeOrPaused.length;

  if (activeOrPaused.length === 0) {
    const archivedNote =
      archivedCount > 0 ? ` (${archivedCount} archived project${archivedCount === 1 ? '' : 's'}).` : '';
    return `You have no active projects yet, Sir${archivedNote} Create one with /project create <name> | <description>.`;
  }

  const lines = activeOrPaused.map((p, idx) => {
    const activeMarker = p.isActive ? ' [ACTIVE]' : '';
    const desc = p.description ? ` - ${p.description}` : '';
    return `${idx + 1}. ${p.name} (${p.projectKey}) [${p.status}, ${p.priority}]${activeMarker}${desc}`;
  });

  const footer =
    archivedCount > 0
      ? `\n\nArchived projects: ${archivedCount}.`
      : '';

  return `Your projects (${activeOrPaused.length}), Sir:\n\n${lines.join('\n')}${footer}`;
}

export function formatProjectTasks(
  project: ProjectRecord,
  tasks: readonly ProjectTask[],
): string {
  if (tasks.length === 0) {
    return `Project "${project.name}" (${project.projectKey}) has no tasks yet, Sir.`;
  }

  const byId = new Map(tasks.map((t) => [t.id, t]));
  const lines = tasks.map((t, idx) => {
    const due = t.dueAt ? ` | due: ${t.dueAt}` : '';
    const dep =
      t.dependsOnTaskId && byId.has(t.dependsOnTaskId)
        ? ` | depends on: ${byId.get(t.dependsOnTaskId)?.title}`
        : '';
    return `${idx + 1}. [${t.status}] ${t.title} (${t.priority})${due}${dep}`;
  });

  return `Tasks for ${project.name} (${project.projectKey}), Sir:\n\n${lines.join('\n')}`;
}

export function formatProjectWorkspace(snapshot: ProjectWorkspaceSnapshot): string {
  const { project, tasks, decisions, memories } = snapshot;
  const openTasks = tasks.filter((t) => t.status !== 'completed' && t.status !== 'cancelled');
  const completedTasks = tasks.filter((t) => t.status === 'completed');
  const activeDecisions = decisions.filter((d) => d.status === 'active');

  const lines: string[] = [
    `Project workspace: ${project.name} (${project.projectKey}), Sir:`,
    `- Status: ${project.status}${project.isActive ? ' (current active workspace)' : ''}`,
    `- Priority: ${project.priority}`,
    ...(project.description ? [`- Description: ${project.description}`] : []),
    `- Tasks: ${openTasks.length} open, ${completedTasks.length} completed`,
    `- Active decisions: ${activeDecisions.length} (${decisions.length} total)`,
    `- Project memories: ${memories.length}`,
  ];

  if (openTasks.length > 0) {
    lines.push('', 'Open tasks:');
    for (const t of openTasks.slice(0, 6)) {
      lines.push(`- [${t.status}] ${t.title} (${t.priority})${t.dueAt ? ` due ${t.dueAt}` : ''}`);
    }
  }

  if (activeDecisions.length > 0) {
    lines.push('', 'Active decisions:');
    for (const d of activeDecisions.slice(0, 5)) {
      lines.push(`- ${d.title}: ${d.summary}`);
    }
  }

  if (memories.length > 0) {
    lines.push('', 'Key memories:');
    for (const m of memories.slice(0, 5)) {
      lines.push(`- [${m.category}] ${m.memoryKey}: ${m.content}`);
    }
  }

  return lines.join('\n');
}

export function formatProjectsPromptContext(
  projects: readonly ProjectRecord[],
  recognition: ProjectRecognitionResult,
  activeTasks: readonly ProjectTask[] = [],
  activeDecisions: readonly ProjectDecision[] = [],
): string {
  const nonArchived = projects.filter((p) => p.status !== 'archived');
  if (nonArchived.length === 0) {
    return '- No projects created yet.';
  }

  const lines: string[] = [
    `Available workspaces: ${nonArchived
      .map((p) => `${p.name} (key: ${p.projectKey}, status: ${p.status}${p.isActive ? ', active' : ''})`)
      .join('; ')}.`,
  ];

  if (recognition.kind === 'ambiguous' && recognition.candidates.length > 1) {
    lines.push(
      `AMBIGUOUS PROJECT REFERENCE: Multiple projects match (${recognition.candidates
        .map((p) => `${p.name} [${p.projectKey}]`)
        .join(', ')}). Ask Sir which project he means before modifying records or answering with project-specific facts.`,
    );
    return lines.join('\n');
  }

  if (recognition.kind === 'matched' && recognition.project) {
    const p = recognition.project;
    lines.push(
      `Focused project (${recognition.source}): ${p.name} (key: ${p.projectKey}, status: ${p.status}, priority: ${p.priority}).`,
    );
    const openTasks = activeTasks.filter((t) => t.status !== 'completed' && t.status !== 'cancelled');
    if (openTasks.length > 0) {
      lines.push(
        'Open project tasks:',
        ...openTasks.slice(0, 8).map(
          (t) => `- [${t.status}] ${t.title} (${t.priority}${t.dueAt ? `, due ${t.dueAt}` : ''})`,
        ),
      );
    }
    const currentDecisions = activeDecisions.filter((d) => d.status === 'active');
    if (currentDecisions.length > 0) {
      lines.push(
        'Active project decisions:',
        ...currentDecisions.slice(0, 6).map(
          (d) => `- ${d.decisionKey}: ${d.title} — ${d.summary}`,
        ),
      );
    }
  }

  return lines.join('\n');
}
