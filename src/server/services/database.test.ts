import test from 'node:test';
import assert from 'node:assert/strict';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createSupabaseStorageForTests } from './database.ts';

function createMockSupabaseClient(options: {
  userRow?: Record<string, unknown> | null;
  lookupError?: string;
  memoryError?: string;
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
          select() {
            return {
              eq() {
                return {
                  order() {
                    return {
                      order() {
                        return {
                          async limit() {
                            if (options.memoryError) {
                              return { data: null, error: { message: options.memoryError } };
                            }
                            return { data: [], error: null };
                          },
                        };
                      },
                    };
                  },
                };
              },
            };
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
