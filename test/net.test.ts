import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { download, Refused, retryDelay } from '../src/net.ts';

/** Real requests, with a clock that only moves when told to. */
let answer: (response: ServerResponse) => void, address: string, closed: number;
const server = createServer((_, response) => { response.on('close', () => { closed++; }); answer(response); });
/** Really waits, for the connection. */
const wait = setTimeout, settle = () => new Promise<void>(resolve => { wait(resolve, 50); });
const start = () => download(fetch, address, new AbortController().signal);

beforeEach(async () => {
  closed = 0;
  await new Promise<void>(resolve => { server.listen(0, resolve); });
  address = `http://localhost:${(server.address() as AddressInfo).port}/`;
});
afterEach(async () => {
  mock.timers.reset();
  server.closeAllConnections();
  await new Promise(resolve => { server.close(resolve); });
});

test('gets a whole file, in however many parts it comes', async () => {
  answer = response => { response.write('one '); setImmediate(() => response.end('two')); };
  assert.equal(new TextDecoder().decode((await start()).file), 'one two');
  answer = response => { response.end(); };
  assert.equal((await start()).file.byteLength, 0);
});

test('a slow download may take as long as it needs, and a stalled one is given up', async () => {
  let response!: ServerResponse, outcome = '';
  const asked = new Promise<void>(resolve => { answer = r => { response = r; resolve(); }; });
  mock.timers.enable({ apis: ['setTimeout'] });
  void start().then(() => { outcome = 'done'; }, error => { outcome = String(error); });
  await asked;
  for (let n = 0; n < 6; n++) {
    response.write('x');
    await settle();
    mock.timers.tick(9000);
    await settle();
  }
  assert.equal(outcome, '', 'after 54 seconds');
  mock.timers.tick(1000);
  await settle();
  assert.match(outcome, /No data for 10 seconds/);
  assert.equal(closed, 1, 'the connection is let go');
});

test('gives up on a fetch that never answers and doesn\'t listen to its signal', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const request = new AbortController(), never = () => new Promise<Response>(() => {});
  const stalled = assert.rejects(download(never, 'x', request.signal), /No data/);
  mock.timers.tick(10_000);
  await stalled;
  const cancelled = assert.rejects(download(never, 'x', request.signal), /enough/);
  request.abort(new Error('enough'));
  await cancelled;
});

test('says why it was refused, and for how long', async () => {
  const refused = async (status: number, after?: string) => {
    answer = response => { response.writeHead(status, after ? { 'retry-after': after } : {}).end(); };
    const error = await start().then(() => null, error => error);
    assert.ok(error instanceof Refused);
    return error;
  };
  assert.deepEqual([(await refused(404)).missing, (await refused(410)).missing, (await refused(503)).missing], [true, true, false]);
  assert.deepEqual([(await refused(503, '20')).hold, (await refused(503, 'soon')).hold, (await refused(429, '86400')).hold], [20_000, 0, 300_000]);
  const { hold } = await refused(503, new Date(Date.now() + 60_000).toUTCString());
  assert.ok(hold > 50_000 && hold <= 60_000);
});

test('waits longer after every try, up to about half a minute', () => {
  const random = mock.method(Math, 'random', () => .5);
  assert.deepEqual([0, 1, 2, 3, 4, 5, 500].map(retryDelay), [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]);
  random.mock.restore();
  assert.notEqual(retryDelay(0), retryDelay(0));
});

test('asks for a part of a file, and takes nothing else for it', async () => {
  let asked: string | undefined;
  const part = (options?: RequestInit) => download(fetch, address, new AbortController().signal, options, { from: 10, bytes: 5 });
  server.once('request', request => { asked = request.headers.range; });
  answer = response => { response.writeHead(206).end('fives'); };
  assert.equal(new TextDecoder().decode((await part({ cache: 'no-store' })).file), 'fives');
  assert.equal(asked, 'bytes=10-14');
  answer = response => { response.end('the whole song'); };
  await assert.rejects(part(), /200.*Range header/);
});
