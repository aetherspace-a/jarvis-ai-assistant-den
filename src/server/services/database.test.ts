import test from 'node:test';
import assert from 'node:assert/strict';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  createInMemoryStorageForTests,
  createSupabaseStorageForTests,
} from './database.ts';

function createMockSupabaseClient(options: {
  userRow?: Record<string, unknown> | null;
  lookupError?: string;
  memoryError?: string;
  legacyMissingProjectKeyColumn?: boolean;
  memoryRows?: Array<Record<string, unknown>>;
}): { client: SupabaseClient; counts: { userSelects: number; userUpserts: number } } {
  const counts = { userSelects: 0, userUpserts: 0 };

  const client = {
    from(table: string) {
      if (table === 'users') {
        return {
          select() {
            return {
              eq() {
                return {
                  async maybeSingle() {
                    counts.userSelects += 1;
                    if (options.lookupError) {
                      return { data: null, error: { message: options.lookupError } };
                    }
                    return { data: options.userRow ?? null, error: null };
                  },
                };
              },
            };
          },
          upsert() {
            counts.userUpserts += 1;
            return {
              select() {
                return {
                  async single() {
                    return {
                      data: options.userRow ?? {
                        telegram_user_id: 42,
                        username: 'deniel',
                        first_name: 'Deniel',
                        voice_mode: 'auto',
                        preferred_voice: 'Kore',
                        created_at: '2026-01-01T00:00:00.000Z',
                        updated_at: '2026-01-01T00:00:00.000Z',
                      },
                      error: null,
                    };
                  },
                };
              },
            };
          },
        };
      }

      if (table === 'user_memories') {
        return {
          select(columns: string) {
            const includesProjectKey = columns.includes('project_key');
            const makeQuery = () => ({
              eq() {
                return makeQuery();
              },
              order() {
                return makeQuery();
              },
              async limit() {
                if (options.legacyMissingProjectKeyColumn && includesProjectKey) {
                  return {
                    data: null,
                    error: { message: 'column user_memories.project_key does not exist' },
                  };
                }
                if (options.memoryError) {
                  return { data: null, error: { message: options.memoryError } };
                }
                return { data: options.memoryRows ?? [], error: null };
              },
            });
            return makeQuery();
          },
        };
      }

      throw new Error(`Unexpected table ${table}`);
    },
  } as unknown as SupabaseClient;

  return { client, counts };
}

test('SupabaseStorageRepository skips redundant upsert and uses cache for unchanged returning user', async () => {
  const existingRow = {
    telegram_user_id: 42,
    username: 'deniel',
    first_name: 'Deniel',
    voice_mode: 'auto',
    preferred_voice: 'Kore',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  };
  const { client, counts } = createMockSupabaseClient({ userRow: existingRow });
  const repo = createSupabaseStorageForTests(client);

  const first = await repo.upsertUser(
    { telegramUserId: 42, username: 'deniel', firstName: 'Deniel' },
    'Kore',
  );
  assert.equal(first.preferredVoice, 'Kore');
  assert.equal(counts.userSelects, 1);
  assert.equal(counts.userUpserts, 0);

  const second = await repo.upsertUser(
    { telegramUserId: 42, username: 'deniel', firstName: 'Deniel' },
    'Kore',
  );
  assert.equal(second.telegramUserId, 42);
  assert.equal(counts.userSelects, 1);
  assert.equal(counts.userUpserts, 0);
});

test('SupabaseStorageRepository propagates database errors instead of falling back to memory', async () => {
  const { client } = createMockSupabaseClient({
    lookupError: 'connection refused',
    memoryError: 'relation "user_memories" does not exist',
  });
  const repo = createSupabaseStorageForTests(client);

  await assert.rejects(
    () => repo.upsertUser({ telegramUserId: 42 }, 'Kore'),
    /Supabase user_lookup failed: connection refused/,
  );

  await assert.rejects(
    () => repo.listMemories(42, 10),
    /Supabase memory_list failed: relation "user_memories" does not exist/,
  );
});

test('SupabaseStorageRepository preserves access to old memory records before project_key migration', async () => {
  const legacyRow = {
    id: 'mem-legacy-1',
    telegram_user_id: 42,
    category: 'preference',
    memory_key: 'preferred_drink',
    content: 'Black coffee.',
    importance: 4,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  };
  const { client } = createMockSupabaseClient({
    legacyMissingProjectKeyColumn: true,
    memoryRows: [legacyRow],
  });
  const repo = createSupabaseStorageForTests(client);

  const memories = await repo.listMemories(42, 10);
  assert.equal(memories.length, 1);
  assert.equal(memories[0].memoryKey, 'preferred_drink');
  assert.equal(memories[0].projectKey, null);
  assert.equal(memories[0].content, 'Black coffee.');
});

test('Storage isolates memories per user, rejects secrets, and supports CRUD + search', async () => {
  const storage = createInMemoryStorageForTests();
  await storage.upsertMemory({
    telegramUserId: 42,
    category: 'project',
    memoryKey: 'dmw_lead',
    projectKey: 'dmw',
    content: 'DMW fabrication sprint starts Monday.',
    importance: 5,
  });
  await storage.upsertMemory({
    telegramUserId: 99,
    category: 'fact',
    memoryKey: 'dmw_lead',
    content: 'Private note belonging to another user.',
    importance: 5,
  });

  const user42Search = await storage.searchMemories(42, 'DMW');
  assert.equal(user42Search.length, 1);
  assert.equal(user42Search[0].content, 'DMW fabrication sprint starts Monday.');

  assert.equal((await storage.getMemory(99, 'dmw_lead'))?.telegramUserId, 99);
  assert.equal(await storage.deleteMemory(42, 'dmw_lead'), true);
  assert.equal(await storage.getMemory(42, 'dmw_lead'), null);
  // User 99 record remains untouched
  assert.ok(await storage.getMemory(99, 'dmw_lead'));

  await assert.rejects(
    () =>
      storage.upsertMemory({
        telegramUserId: 42,
        category: 'general',
        memoryKey: 'secret_note',
        content: 'My API key is sk-live-1234567890abcdefghij',
      }),
    /Refused to store/,
  );
});
