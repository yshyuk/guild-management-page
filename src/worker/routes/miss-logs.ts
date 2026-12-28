import { Hono } from 'hono';
import { and, asc, eq, gte, inArray, lte } from 'drizzle-orm';
import { getDb, type DB } from '../db/client';
import { missLogs, missLogMembers, members } from '../db/schema';
import type { AppEnv } from '../types';
import type { ContentType } from '@/lib/types';

const app = new Hono<AppEnv>();

type LogBody = {
  date?: string;
  content?: ContentType;
  memberIds?: number[];
};

async function membersByLogIds(db: DB, logIds: number[]): Promise<Map<number, string[]>> {
  const byLog = new Map<number, string[]>();
  if (logIds.length === 0) return byLog;
  const rows = await db
    .select({ missLogId: missLogMembers.missLogId, name: members.name })
    .from(missLogMembers)
    .innerJoin(members, eq(missLogMembers.memberId, members.id))
    .where(inArray(missLogMembers.missLogId, logIds));
  for (const r of rows) {
    const list = byLog.get(r.missLogId) ?? [];
    list.push(r.name);
    byLog.set(r.missLogId, list);
  }
  return byLog;
}

// 날짜·컨텐츠당 1건. 확인과 쓰기를 한 SQL 문장에 넣어 동시 저장도 한쪽만 통과시킨다.
// (유니크 인덱스는 운영 DB 의 기존 중복 행을 정리한 뒤에야 만들 수 있다)
async function idForSlot(d1: D1Database, date: string, content: string, exceptId = 0) {
  const row = await d1
    .prepare('SELECT id FROM miss_logs WHERE date = ? AND content = ? AND id <> ? ORDER BY id LIMIT 1')
    .bind(date, content, exceptId)
    .first<{ id: number }>();
  return row?.id;
}

const duplicateBody = (id: number | undefined) => ({ error: 'Miss log already exists', id });

async function loadLog(db: DB, id: number) {
  const [log] = await db.select().from(missLogs).where(eq(missLogs.id, id));
  if (!log) return null;
  const byLog = await membersByLogIds(db, [id]);
  return {
    id: log.id,
    date: log.date,
    content: log.content as ContentType,
    members: byLog.get(id) ?? [],
  };
}

app.get('/', async (c) => {
  const start = c.req.query('start');
  const end = c.req.query('end');
  const db = getDb(c.env.DB);

  const where =
    start && end ? and(gte(missLogs.date, start), lte(missLogs.date, end)) : undefined;

  const logRows = await db
    .select()
    .from(missLogs)
    .where(where)
    .orderBy(asc(missLogs.date), asc(missLogs.id));

  const byLog = await membersByLogIds(
    db,
    logRows.map((l) => l.id),
  );

  return c.json(
    logRows.map((l) => ({
      id: l.id,
      date: l.date,
      content: l.content as ContentType,
      members: byLog.get(l.id) ?? [],
    })),
  );
});

app.post('/', async (c) => {
  const body = await c.req.json<LogBody>();
  if (!body.date || !body.content) {
    return c.json({ error: 'date and content are required' }, 400);
  }
  const memberIds = body.memberIds ?? [];
  const db = getDb(c.env.DB);

  // 헤더와 명단을 한 트랜잭션에서 쓴다. 첫 INSERT가 0행이면 기존 명단을 건드리지 않는다.
  const [inserted] = await c.env.DB.batch<{ id: number }>([
    c.env.DB.prepare(
      `INSERT INTO miss_logs (date, content) SELECT ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM miss_logs WHERE date = ? AND content = ?)
       RETURNING id`,
    ).bind(body.date, body.content, body.date, body.content),
    c.env.DB.prepare(
      `INSERT INTO miss_log_members (miss_log_id, member_id)
       SELECT l.id, m.value FROM miss_logs l CROSS JOIN json_each(?) m
       WHERE changes() = 1 AND l.date = ? AND l.content = ?`,
    ).bind(JSON.stringify(memberIds), body.date, body.content),
  ]);
  const created = inserted.results[0];
  if (!created) {
    return c.json(duplicateBody(await idForSlot(c.env.DB, body.date, body.content)), 409);
  }

  const result = await loadLog(db, created.id);
  return c.json(result, 201);
});

app.patch('/:id', async (c) => {
  const id = Number(c.req.param('id'));
  if (Number.isNaN(id)) return c.json({ error: 'Invalid id' }, 400);

  const body = await c.req.json<LogBody>();
  const db = getDb(c.env.DB);

  const current = await loadLog(db, id);
  if (!current) return c.json({ error: 'Miss log not found' }, 404);

  const date = body.date || current.date;
  const content = body.content || current.content;
  // 기존 중복 행은 제자리에서 편집할 수 있다. 이동이 거절되면 명단도 그대로 둔다.
  const writes = [
    c.env.DB.prepare(
      `UPDATE miss_logs SET date = ?, content = ?
       WHERE id = ? AND ((date = ? AND content = ?) OR
         NOT EXISTS (SELECT 1 FROM miss_logs WHERE date = ? AND content = ? AND id <> ?))
       RETURNING id`,
    ).bind(date, content, id, date, content, date, content, id),
  ];
  if (Array.isArray(body.memberIds)) {
    const matched = 'SELECT id FROM miss_logs WHERE id = ? AND date = ? AND content = ?';
    writes.push(
      c.env.DB.prepare(`DELETE FROM miss_log_members WHERE miss_log_id IN (${matched})`).bind(id, date, content),
      c.env.DB.prepare(
        `INSERT INTO miss_log_members (miss_log_id, member_id)
         SELECT l.id, m.value FROM (${matched}) l CROSS JOIN json_each(?) m`,
      ).bind(id, date, content, JSON.stringify(body.memberIds)),
    );
  }
  const [changed] = await c.env.DB.batch(writes);
  if (!changed.results.length) return c.json(duplicateBody(await idForSlot(c.env.DB, date, content, id)), 409);

  const result = await loadLog(db, id);
  if (!result) return c.json({ error: 'Miss log not found' }, 404);
  return c.json(result);
});

app.delete('/:id', async (c) => {
  const id = Number(c.req.param('id'));
  if (Number.isNaN(id)) return c.json({ error: 'Invalid id' }, 400);

  const db = getDb(c.env.DB);
  await db.delete(missLogs).where(eq(missLogs.id, id));
  return c.json({ success: true });
});

export default app;
