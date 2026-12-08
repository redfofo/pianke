import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountDatabase } from './accounts.js';
import { Catalog, type CatalogItem } from './catalog.js';

const password = 'resume-test-password';

test('continue watching keeps a series after an episode finishes, pointing at the next episode', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'short-resume-'));
  const env = { DATA_DIR: process.env.DATA_DIR, ADMIN_PASSWORD: process.env.ADMIN_PASSWORD, ADMIN_USERNAME: process.env.ADMIN_USERNAME, CAPY_BACKEND_URL: process.env.CAPY_BACKEND_URL };
  process.env.DATA_DIR = dir;
  process.env.CAPY_BACKEND_URL = '';
  process.env.ADMIN_USERNAME = 'admin';
  process.env.ADMIN_PASSWORD = password;
  const { createApp } = await import('./index.js');
  const app = await createApp();
  const accounts = new AccountDatabase(dir);
  t.after(async () => {
    await app.close();
    accounts.db.close();
    await rm(dir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });

  const catalog = new Catalog(accounts);
  const now = Date.now();
  const base = { sourceId: 'hongguo', overview: '', posterUrl: '', mediaType: 'Video', createdAt: now, updatedAt: now, detailAt: now, available: 1 };
  const row = (id: string, type: CatalogItem['type'], parentId: string, indexNumber: number | null = null): CatalogItem =>
    ({ ...base, id, type, parentId, link: `/drama/${id}`, upstreamId: id, name: id, indexNumber, parentIndexNumber: type === 'Episode' ? 1 : null });
  catalog.upsert(row('series', 'Series', Catalog.libraryId('hongguo')));
  catalog.upsert(row('season', 'Season', 'series', 1));
  for (const n of [43, 44, 45]) catalog.upsert(row(`ep${n}`, 'Episode', 'season', n));
  catalog.upsert(row('movie', 'Movie', Catalog.libraryId('hongguo')));

  const login = await app.inject({
    method: 'POST', url: '/emby/Users/AuthenticateByName',
    headers: { 'x-emby-authorization': 'MediaBrowser Client="Hills Windows", Device="Test", DeviceId="resume-test", Version="0.5.0"' },
    payload: { Username: 'admin', Pw: password },
  });
  assert.equal(login.statusCode, 200, login.body);
  const headers = { 'x-emby-token': login.json().AccessToken as string };
  const userId = login.json().User.Id as string;
  const resume = async () => {
    const response = await app.inject({ url: `/emby/Users/${userId}/Items/Resume?Limit=15`, headers });
    assert.equal(response.statusCode, 200, response.body);
    return response.json().Items.map((item: { Id: string }) => item.Id);
  };
  const stop = (ItemId: string, PositionTicks: number) =>
    app.inject({ method: 'POST', url: '/emby/Sessions/Playing/Stopped', headers, payload: { ItemId, PositionTicks, RunTimeTicks: 600_000_000 } });

  catalog.patchUserData(userId, 'movie', { positionTicks: 100_000_000, runtimeTicks: 600_000_000, lastPlayedAt: now - 1000 });
  assert.equal((await stop('ep43', 300_000_000)).statusCode, 200);
  assert.deepEqual(await resume(), ['ep43', 'movie'], 'a part-watched episode resumes');
  assert.equal((await stop('ep43', 600_000_000)).statusCode, 200);
  assert.deepEqual(await resume(), ['ep44', 'movie'], 'a finished episode hands over to the next one');
  const nextUp = await app.inject({ url: `/emby/Shows/NextUp?UserId=${userId}`, headers });
  assert.deepEqual(nextUp.json().Items.map((item: { Id: string }) => item.Id), ['ep44'], 'NextUp lists series only');
  await stop('ep44', 600_000_000);
  await stop('ep45', 600_000_000);
  assert.deepEqual(await resume(), ['movie'], 'a series watched to its last episode leaves the row');
});
