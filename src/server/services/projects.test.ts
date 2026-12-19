import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServerApp } from '../app.ts';
import type { AppConfig } from '../config.ts';
import { createJarvisIntegrations } from '../integrations/registry.ts';
import type { ValidatedTelegramInput } from '../types.ts';
import { createInMemoryStorageForTests } from './database.ts';
import { processAuthorizedTelegramMessage } from './jarvis.ts';
import { parseTelegramCommand, selectRelevantMemories } from './memory.ts';
import {
  detectTaskDependencyCycle,
  inspectProjectDecisionCandidate,
  recognizeProjectFromContext,
} from './projects.ts';

function makeTestConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    nodeEnv: 'test',
    port: 0,
    appUrl: 'https://example.vercel.app',
    geminiApiKey: 'test-gemini-key',
    geminiChatModel: 'gemini-3.5-flash-lite',
    telegramBotToken: '123456:test-telegram-token',
    telegramWebhookSecret: 'secret',
    allowedTelegramUserIds: [42],
    supabaseUrl: '',
    supabaseServiceRoleKey: '',
    defaultTtsVoice: 'Kore',
    rateLimitMaxRequests: 20,
    rateLimitWindowMs: 60_000,
    setupAdminToken: 'admin-token-123',
    maxUploadBytes: 15 * 1024 * 1024,
    historyWindowSize: 12,
    timezone: 'Asia/Manila',
    ...overrides,
  };
}

function makeFakeTelegram() {
  const sentTexts: Array<{ chatId: number; text: string; replyToMessageId?: number }> = [];
  return {
    sentTexts,
    client: {
      async sendChatAction() {},
      async sendTextMessage(chatId: number, text: string, replyToMessageId?: number) {
        sentTexts.push({ chatId, text, replyToMessageId });
      },
      async sendVoiceOrAudio() {},
      async downloadTelegramFile() {
        return { buffer: Buffer.from(''), filePath: '' };
      },
    },
  };
}

function makeTextInput(text: string, updateId: number = 9001, userId: number = 42): ValidatedTelegramInput {
  return {
    updateId,
    messageId: updateId,
    chatId: userId,
    chatType: 'private',
    userId,
    firstName: 'Deniel',
    modality: 'text',
    text,
  };
}

async function withTestServer(
  app: ReturnType<typeof createServerApp>,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
}

test('project CRUD prevents duplicates, enforces secrets guard, supports archive and delete', async () => {
  const storage = createInMemoryStorageForTests();

  const created = await storage.createProject({
    telegramUserId: 42,
    name: 'DMW Portal',
    description: 'Worker deployment tracking portal',
    priority: 'high',
    setActive: true,
  });
  assert.equal(created.projectKey, 'dmw_portal');
  assert.equal(created.status, 'active');
  assert.equal(created.isActive, true);

  // Duplicate by key
  await assert.rejects(
    () =>
      storage.createProject({
        telegramUserId: 42,
        name: 'Different Name',
        projectKey: 'dmw_portal',
      }),
    /already exists/i,
  );

  // Duplicate by comparable name
  await assert.rejects(
    () =>
      storage.createProject({
        telegramUserId: 42,
        name: 'dmw-portal!',
        projectKey: 'dmw_v2',
      }),
    /already exists/i,
  );

  // Secret rejection
  await assert.rejects(
    () =>
      storage.createProject({
        telegramUserId: 42,
        name: 'Secrets Test',
        description: 'OPENAI api_key=sk-1234567890abcdefghijklmnop',
      }),
    /Refused to store sensitive credentials/i,
  );

  // Update
  const updated = await storage.updateProject(42, created.projectKey, {
    priority: 'critical',
    description: 'Updated description',
  });
  assert.equal(updated?.priority, 'critical');
  assert.equal(updated?.description, 'Updated description');

  // Archive deactivates workspace
  const archived = await storage.archiveProject(42, created.projectKey);
  assert.equal(archived?.status, 'archived');
  assert.equal(archived?.isActive, false);

  const activeOnly = await storage.listProjects(42, false);
  assert.equal(activeOnly.length, 0);
  const withArchived = await storage.listProjects(42, true);
  assert.equal(withArchived.length, 1);

  // Delete removes project
  const deleted = await storage.deleteProject(42, created.projectKey);
  assert.equal(deleted, true);
  assert.equal((await storage.listProjects(42, true)).length, 0);
});

test('strict user isolation across projects, tasks, decisions, and workspace snapshots', async () => {
  const storage = createInMemoryStorageForTests();

  const p1 = await storage.createProject({
    telegramUserId: 42,
    name: 'WWCF Pandi',
    description: 'Church portal',
  });
  const t1 = await storage.createProjectTask({
    telegramUserId: 42,
    projectKey: p1.projectKey,
    title: 'Finalize schedule',
  });
  await storage.recordProjectDecision({
    telegramUserId: 42,
    projectKey: p1.projectKey,
    title: 'Hosting provider',
    summary: 'Use Vercel for hosting',
  });

  // Another user cannot see, update, delete, or link tasks to user 42's project
  assert.equal((await storage.listProjects(99, true)).length, 0);
  assert.equal(await storage.getProject(99, p1.projectKey), null);
  assert.equal(await storage.getProjectWorkspace(99, p1.projectKey), null);
  assert.equal(await storage.deleteProject(99, p1.projectKey), false);
  assert.equal((await storage.listProjectTasks(99, p1.projectKey, 'all')).length, 0);
  assert.equal(await storage.deleteProjectTask(99, p1.projectKey, t1.id), false);
  assert.equal((await storage.listProjectDecisions(99, p1.projectKey, 'all')).length, 0);
});

test('project memory isolation keeps unrelated project memories separate while preserving global ones', async () => {
  const storage = createInMemoryStorageForTests();
  await storage.upsertMemory({
    telegramUserId: 42,
    category: 'preference',
    memoryKey: 'reply_tone',
    content: 'Prefers concise executive updates.',
    importance: 5,
  });
  await storage.upsertMemory({
    telegramUserId: 42,
    category: 'project',
    memoryKey: 'dmw_deadline',
    projectKey: 'dmw',
    content: 'DMW report is due Friday.',
    importance: 5,
  });
  await storage.upsertMemory({
    telegramUserId: 42,
    category: 'project',
    memoryKey: 'school_exam',
    projectKey: 'school',
    content: 'Final exam is on Monday.',
    importance: 5,
  });

  const all = await storage.listMemories(42, 20);
  const isolated = selectRelevantMemories('status update', all, 8, {
    activeProjectKey: 'dmw',
    isolateOtherProjects: true,
  });

  const keys = isolated.map((m) => m.memoryKey);
  assert.ok(keys.includes('dmw_deadline'));
  assert.ok(keys.includes('reply_tone'));
  assert.ok(!keys.includes('school_exam'));
});

test('project tasks support dependencies, cycle rejection, and linked reminder completion', async () => {
  const storage = createInMemoryStorageForTests();
  const project = await storage.createProject({
    telegramUserId: 42,
    name: 'School Thesis',
    projectKey: 'school',
  });
  const otherProject = await storage.createProject({
    telegramUserId: 42,
    name: 'DMW App',
    projectKey: 'dmw',
  });

  const reminder = await storage.createReminder({
    telegramUserId: 42,
    chatId: 42,
    title: 'Submit chapter 1',
  });
  const taskA = await storage.createProjectTask({
    telegramUserId: 42,
    projectKey: project.projectKey,
    title: 'Draft chapter 1',
    priority: 'high',
    reminderId: reminder.id,
  });
  const taskB = await storage.createProjectTask({
    telegramUserId: 42,
    projectKey: project.projectKey,
    title: 'Review chapter 1',
    dependsOnTaskId: taskA.id,
  });

  // Cross-project dependency rejected
  await assert.rejects(
    () =>
      storage.createProjectTask({
        telegramUserId: 42,
        projectKey: otherProject.projectKey,
        title: 'Invalid link',
        dependsOnTaskId: taskA.id,
      }),
    /not found in this project/i,
  );

  // Cycle detection helper + update enforcement
  assert.equal(detectTaskDependencyCycle(taskA.id, taskB.id, [taskA, taskB]), true);
  await assert.rejects(
    () =>
      storage.updateProjectTask(42, project.projectKey, taskA.id, {
        dependsOnTaskId: taskB.id,
      }),
    /cycle/i,
  );

  // Completing linked task also completes the reminder
  const completed = await storage.completeProjectTask(42, project.projectKey, taskA.id);
  assert.equal(completed?.status, 'completed');
  const pendingReminders = await storage.listReminders(42, 'pending');
  assert.equal(pendingReminders.length, 0);
});

test('project recognition handles prompt, active workspace, recent context, and ambiguity', async () => {
  const storage = createInMemoryStorageForTests();
  const dmwWeb = await storage.createProject({
    telegramUserId: 42,
    name: 'DMW Web Portal',
    projectKey: 'dmw_web',
  });
  const dmwMobile = await storage.createProject({
    telegramUserId: 42,
    name: 'DMW Mobile Portal',
    projectKey: 'dmw_mobile',
  });
  const school = await storage.createProject({
    telegramUserId: 42,
    name: 'School Capstone',
    projectKey: 'school',
  });
  const projects = await storage.listProjects(42, true);

  // Clear prompt match
  const r1 = recognizeProjectFromContext('Update my School Capstone status', projects);
  assert.equal(r1.kind, 'matched');
  assert.equal(r1.source, 'prompt');
  assert.equal(r1.project?.projectKey, school.projectKey);

  // Ambiguous prompt match (DMW Web Portal vs DMW Mobile Portal)
  const r2 = recognizeProjectFromContext('What is the status of the DMW portal?', projects);
  assert.equal(r2.kind, 'ambiguous');
  assert.equal(r2.candidates.length, 2);

  // Context fallback when no active workspace
  const r3 = recognizeProjectFromContext('What tasks are remaining?', projects, [
    {
      id: '1',
      telegramUserId: 42,
      chatId: 42,
      role: 'user',
      inputType: 'text',
      content: 'Let us review the School Capstone deliverables',
      createdAt: new Date().toISOString(),
    },
  ]);
  assert.equal(r3.kind, 'matched');
  assert.equal(r3.source, 'context');
  assert.equal(r3.project?.projectKey, school.projectKey);

  // Active workspace takes precedence over older chat context
  await storage.switchActiveProject(42, dmwWeb.projectKey);
  const refreshed = await storage.listProjects(42, true);
  const r4 = recognizeProjectFromContext('Add a task for tomorrow', refreshed, [
    {
      id: '1',
      telegramUserId: 42,
      chatId: 42,
      role: 'user',
      inputType: 'text',
      content: 'We talked about School Capstone earlier',
      createdAt: new Date().toISOString(),
    },
  ]);
  assert.equal(r4.kind, 'matched');
  assert.equal(r4.source, 'active');
  assert.equal(r4.project?.projectKey, dmwWeb.projectKey);
  assert.ok(dmwMobile.projectKey);
});

test('decision tracking detects duplicates/conflicts and supports superseding', async () => {
  const storage = createInMemoryStorageForTests();
  const project = await storage.createProject({
    telegramUserId: 42,
    name: 'JARVIS Assistant',
    projectKey: 'jarvis',
  });
  const first = await storage.recordProjectDecision({
    telegramUserId: 42,
    projectKey: project.projectKey,
    decisionKey: 'chat_model',
    title: 'Primary chat model',
    summary: 'Use gemini-3.8-flash for chat responses',
  });

  const existing = await storage.listProjectDecisions(42, project.projectKey, 'all');
  const dup = inspectProjectDecisionCandidate(
    {
      decisionKey: 'chat_model',
      title: 'Primary chat model',
      summary: 'Use gemini-3.8-flash for chat responses',
    },
    existing,
  );
  assert.equal(dup.status, 'duplicate');

  const conflict = inspectProjectDecisionCandidate(
    {
      decisionKey: 'chat_model',
      title: 'Primary chat model',
      summary: 'Switch to gemini-3.5-flash-lite for chat responses',
    },
    existing,
  );
  assert.equal(conflict.status, 'conflict');

  // Supersede via tool
  const projectsTool = createJarvisIntegrations(storage).find((i) => i.id === 'projects')!;
  const res = await projectsTool.execute(
    'record_project_decision',
    {
      action: 'supersede',
      projectKeyOrName: 'jarvis',
      decisionKey: 'chat_model',
      title: 'Primary chat model',
      summary: 'Use gemini-3.5-flash-lite for chat responses',
      reason: 'Lower latency',
      confirmSupersede: true,
    },
    { telegramUserId: 42, chatId: 42 },
  );
  assert.equal(res.ok, true);

  const after = await storage.listProjectDecisions(42, project.projectKey, 'all');
  assert.equal(after.length, 2);
  const old = after.find((d) => d.id === first.id);
  assert.equal(old?.status, 'superseded');
  assert.ok(old?.supersededByDecisionId);
});

test('projects integration delete_project requires confirmation and manage_project_task links reminders', async () => {
  const storage = createInMemoryStorageForTests();
  const projectsTool = createJarvisIntegrations(storage).find((i) => i.id === 'projects')!;
  const ctx = { telegramUserId: 42, chatId: 42 };

  await projectsTool.execute('create_project', { name: 'WWCF Pandi', priority: 'high' }, ctx);
  const taskRes = await projectsTool.execute(
    'manage_project_task',
    {
      action: 'create',
      projectKeyOrName: 'WWCF Pandi',
      title: 'Prepare Sunday slides',
      createReminder: true,
    },
    ctx,
  );
  assert.equal(taskRes.ok, true);
  assert.equal(taskRes.reminderLinked, true);
  assert.equal((await storage.listReminders(42, 'pending')).length, 1);

  const refusedDelete = await projectsTool.execute(
    'delete_project',
    { projectKeyOrName: 'wwcf_pandi' },
    ctx,
  );
  assert.equal(refusedDelete.ok, false);
  assert.equal(refusedDelete.needsConfirmation, true);

  const confirmedDelete = await projectsTool.execute(
    'delete_project',
    { projectKeyOrName: 'wwcf_pandi', confirmDelete: true },
    ctx,
  );
  assert.equal(confirmedDelete.ok, true);
  assert.equal((await storage.listProjects(42, true)).length, 0);
});

test('Telegram /projects and /project commands work end-to-end with confirmation gate', async () => {
  assert.deepEqual(parseTelegramCommand('/projects'), { type: 'projects' });
  assert.deepEqual(parseTelegramCommand('/project create DMW | Main tracking app'), {
    type: 'project',
    action: 'create',
    name: 'DMW',
    description: 'Main tracking app',
  });
  assert.deepEqual(parseTelegramCommand('/project delete dmw confirm'), {
    type: 'project',
    action: 'delete',
    query: 'dmw',
    confirmed: true,
  });

  const storage = createInMemoryStorageForTests();
  const telegram = makeFakeTelegram();
  const config = makeTestConfig();

  const run = (text: string, id: number) =>
    processAuthorizedTelegramMessage(makeTextInput(text, id), config, {
      storage,
      telegram: telegram.client,
    });

  await run('/project create DMW | Deployment portal', 101);
  assert.match(telegram.sentTexts.at(-1)!.text, /Created project "DMW"/i);

  await run('/projects', 102);
  assert.match(telegram.sentTexts.at(-1)!.text, /DMW \(dmw\)/i);

  await run('/project switch dmw', 103);
  assert.match(telegram.sentTexts.at(-1)!.text, /Active workspace switched to DMW/i);

  await run('/project show', 104);
  assert.match(telegram.sentTexts.at(-1)!.text, /Project workspace: DMW/i);

  await run('/project tasks', 105);
  assert.match(telegram.sentTexts.at(-1)!.text, /has no tasks yet/i);

  // Delete without confirm is blocked
  await run('/project delete dmw', 106);
  assert.match(telegram.sentTexts.at(-1)!.text, /\/project delete dmw confirm/i);
  assert.equal((await storage.listProjects(42, true)).length, 1);

  // Delete with confirm succeeds
  await run('/project delete dmw confirm', 107);
  assert.match(telegram.sentTexts.at(-1)!.text, /Permanently deleted project "DMW"/i);
  assert.equal((await storage.listProjects(42, true)).length, 0);
});

test('normal chat isolates project memories and injects focused workspace context', async () => {
  const storage = createInMemoryStorageForTests();
  const telegram = makeFakeTelegram();
  const config = makeTestConfig();

  await storage.createProject({
    telegramUserId: 42,
    name: 'DMW Portal',
    projectKey: 'dmw',
    setActive: true,
  });
  await storage.createProjectTask({
    telegramUserId: 42,
    projectKey: 'dmw',
    title: 'Ship deployment status report',
    priority: 'high',
  });
  await storage.upsertMemory({
    telegramUserId: 42,
    category: 'project',
    memoryKey: 'dmw_contact',
    projectKey: 'dmw',
    content: 'Lead coordinator is Director Santos.',
    importance: 5,
  });
  await storage.upsertMemory({
    telegramUserId: 42,
    category: 'project',
    memoryKey: 'school_secret_topic',
    projectKey: 'school',
    content: 'Biology thesis outline.',
    importance: 5,
  });

  let capturedInstruction = '';
  let capturedToolIds: string[] = [];

  await processAuthorizedTelegramMessage(makeTextInput('What tasks remain for DMW?', 201), config, {
    storage,
    telegram: telegram.client,
    generateReply: async (opts) => {
      capturedInstruction = opts.systemInstruction;
      capturedToolIds = opts.integrations.map((i) => i.id);
      return { text: 'You have one open task for DMW Portal, Sir.', toolsUsed: [] };
    },
  });

  assert.match(capturedInstruction, /Ship deployment status report/);
  assert.match(capturedInstruction, /Director Santos/);
  assert.doesNotMatch(capturedInstruction, /Biology thesis outline/);
  assert.ok(capturedToolIds.includes('projects'));
});

test('protected /api/projects REST endpoints enforce auth and support full workspace lifecycle', async () => {
  const storage = createInMemoryStorageForTests();
  const app = createServerApp({
    getConfigOverride: () => makeTestConfig({ setupAdminToken: 'secret-admin' }),
    storageOverride: storage,
  });

  await withTestServer(app, async (baseUrl) => {
    // Unauthorized
    const unauth = await fetch(`${baseUrl}/api/projects`);
    assert.equal(unauth.status, 401);

    const headers = {
      Authorization: 'Bearer secret-admin',
      'Content-Type': 'application/json',
    };

    // Create
    const createRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'WWCF Pandi',
        description: 'Ministry planning',
        priority: 'high',
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as { project: { projectKey: string } };
    assert.equal(created.project.projectKey, 'wwcf_pandi');

    // Task creation
    const taskRes = await fetch(`${baseUrl}/api/projects/wwcf_pandi/tasks`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'Draft announcement', priority: 'medium' }),
    });
    assert.equal(taskRes.status, 201);

    // Decision conflict detection
    const d1 = await fetch(`${baseUrl}/api/projects/wwcf_pandi/decisions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        decisionKey: 'venue',
        title: 'Event venue',
        summary: 'Main hall',
      }),
    });
    assert.equal(d1.status, 201);

    const dConflict = await fetch(`${baseUrl}/api/projects/wwcf_pandi/decisions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        decisionKey: 'venue',
        title: 'Event venue',
        summary: 'Outdoor pavilion',
      }),
    });
    assert.equal(dConflict.status, 409);

    // Workspace snapshot
    const wsRes = await fetch(`${baseUrl}/api/projects/wwcf_pandi`, { headers });
    assert.equal(wsRes.status, 200);
    const ws = (await wsRes.json()) as { workspace: { tasks: unknown[]; decisions: unknown[] } };
    assert.equal(ws.workspace.tasks.length, 1);
    assert.equal(ws.workspace.decisions.length, 1);

    // Delete blocked without confirm
    const delBlocked = await fetch(`${baseUrl}/api/projects/wwcf_pandi`, {
      method: 'DELETE',
      headers,
    });
    assert.equal(delBlocked.status, 400);

    // Delete succeeds with confirm=true
    const delOk = await fetch(`${baseUrl}/api/projects/wwcf_pandi?confirm=true`, {
      method: 'DELETE',
      headers,
    });
    assert.equal(delOk.status, 200);
  });
});
