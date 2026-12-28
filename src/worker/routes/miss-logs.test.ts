// 실제 마이그레이션 SQL 을 적용한 메모리 SQLite 에 D1 인터페이스를 얇게 씌워 라우트를 호출한다.
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import app from './miss-logs';

let db: DatabaseSync;

function d1() {
  const statement = (query: string, params: SQLInputValue[] = []) => {
    const all = () => db.prepare(query).all(...params);
    return {
      execute: all,
      bind: (...p: SQLInputValue[]) => statement(query, p),
      all: async () => ({ results: all(), success: true }),
      first: async () => all()[0] ?? null,
      run: async () => ({ success: true, meta: db.prepare(query).run(...params) }),
      raw: async () => {
        const s = db.prepare(query);
        s.setReturnArrays(true);
        return s.all(...params);
      },
    };
  };
  return {
    prepare: statement,
    batch: async (statements: { execute: () => unknown[] }[]) => {
      db.exec('BEGIN');
      try {
        const results = statements.map((stmt) => ({ results: stmt.execute() }));
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

const call = (path: string, method = 'GET', body?: unknown) =>
  app.request(
    path,
    { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined },
    { DB: d1() },
  );

const count = () => (db.prepare('SELECT COUNT(*) AS n FROM miss_logs').get() as { n: number }).n;
const entry = { date: '2026-11-10', content: '길드전', memberIds: [1, 2] };

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  const dir = new URL('../../../drizzle/', import.meta.url);
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    db.exec(readFileSync(new URL(file, dir), 'utf8'));
  }
  db.exec("INSERT INTO members (name) VALUES ('A'), ('B'), ('C')");
});

describe('POST /api/miss-logs 중복 방지', () => {
  it('같은 날짜·컨텐츠의 두 번째 저장은 409 와 기존 id 를 주고 명단을 바꾸지 않는다', async () => {
    const first = await call('/', 'POST', entry);
    expect(first.status).toBe(201);
    const { id } = (await first.json()) as { id: number };

    const second = await call('/', 'POST', { ...entry, memberIds: [3] });
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ id });
    expect(count()).toBe(1);

    const rows = (await (await call('/?start=2026-11-10&end=2026-11-10')).json()) as { members: string[] }[];
    expect(rows[0].members.sort()).toEqual(['A', 'B']);
  });

  it('동시에 보낸 저장도 한 행만 만든다', async () => {
    const statuses = await Promise.all([call('/', 'POST', entry), call('/', 'POST', entry)]);
    expect(statuses.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(count()).toBe(1);
  });

  it('날짜나 컨텐츠가 다르면 새 행을 만든다', async () => {
    await call('/', 'POST', entry);
    expect((await call('/', 'POST', { ...entry, content: '공성전' })).status).toBe(201);
    expect((await call('/', 'POST', { ...entry, date: '2026-11-11' })).status).toBe(201);
    expect(count()).toBe(3);
  });
});

describe('PATCH /api/miss-logs/:id', () => {
  it('다른 기록이 있는 날짜·컨텐츠로는 옮기지 못한다', async () => {
    await call('/', 'POST', entry);
    const other = (await (await call('/', 'POST', { ...entry, date: '2026-11-11' })).json()) as { id: number };
    const res = await call(`/${other.id}`, 'PATCH', { date: entry.date, content: entry.content, memberIds: [3] });
    expect(res.status).toBe(409);
    const rows = (await (await call('/?start=2026-11-11&end=2026-11-11')).json()) as { members: string[] }[];
    expect(rows[0].members.sort()).toEqual(['A', 'B']);
  });

  it('이미 중복된 기존 행도 자기 날짜·컨텐츠 그대로는 수정할 수 있고 다른 행은 남는다', async () => {
    db.exec("INSERT INTO miss_logs (date, content) VALUES ('2026-11-10','길드전'), ('2026-11-10','길드전')");
    const res = await call('/2', 'PATCH', { date: entry.date, content: entry.content, memberIds: [3] });
    expect(res.status).toBe(200);
    expect(count()).toBe(2);
  });

  it('없는 id 는 404', async () => {
    expect((await call('/99', 'PATCH', { memberIds: [] })).status).toBe(404);
  });
});


it('명단 저장이 실패하면 새 기록과 기존 명단 삭제를 모두 롤백한다', async () => {
  const invalid = { ...entry, memberIds: [1, 1] };
  expect((await call('/', 'POST', invalid)).status).toBe(500);
  expect(count()).toBe(0);
  const { id } = (await (await call('/', 'POST', entry)).json()) as { id: number };
  expect((await call('/' + id, 'PATCH', invalid)).status).toBe(500);
  const rows = await (await call('/')).json() as { members: string[] }[];
  expect(rows[0].members.sort()).toEqual(['A', 'B']);
});
