// Native integration test. Build the release binary first or set OPEN_JCAM_ENGINE.
'use strict';
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');

const engine = process.env.OPEN_JCAM_ENGINE || path.resolve(__dirname, '../rust/target/release',
  process.platform === 'win32' ? 'open-jcam.exe' : 'open-jcam');
const run = promisify(execFile);
const iso = at => new Date(at).toISOString();

function agent(id, program) {
  const history = [];
  const cnc = {
    id, requests: [], seeds: 0, offline: false, burst: false,
    instance: 101, first: 1, outOfRange: [],
    order: { machine: id, workOrder: 'WO-' + id, id: 'LOT-' + id, job: 'a'.repeat(64),
      programs: [{ program, sha256: 'b'.repeat(64) }], finished: false, actual: {} },
    get next() { return history.length + 1; },
    output(count) {
      const at = Date.now();
      add(at, 'PartCount', 'total', 100 + count, 'ALL');
      add(at, 'PartCount', 'good', 98 + count, 'GOOD');
    },
    baseline(tool, count) {
      const at = Date.now();
      add(at, 'Availability', 'availability', 'AVAILABLE');
      add(at, 'Execution', 'exec', 'ACTIVE');
      add(at, 'ToolNumber', 'tool', tool);
      add(at, 'Program', 'main', program, 'MAIN');
      add(at, 'shop:WorkOrder', 'order', this.order.workOrder);
      this.output(count);
    },
    backlog() {
      const at = Date.now();
      for (let i = 0; i < 499; i++) add(at, 'ControllerMode', 'mode', i % 2 ? 'MANUAL' : 'AUTOMATIC');
      // T3 ends page one. Returning to T1 begins page two.
      add(at, 'ToolNumber', 'tool', 'T3');
      add(at, 'ToolNumber', 'tool', 'T1');
      this.output(4);
    },
    expire() {
      this.output(400);
      this.first = this.next;
      this.baseline('T8', 500);
      add(Date.now(), 'ToolNumber', 'tool', 'T9');
      this.output(501);
    },
    reboot() {
      this.instance++;
      history.length = 0;
      this.first = 1;
      this.baseline('T12', 900);
    },
    async read(from) {
      if (from === null) this.seeds++;
      else this.requests.push(from);
      if (this.offline) return null;
      if (from !== null && (from < this.first || from > this.next)) {
        this.outOfRange.push(from);
        return '<MTConnectError xmlns="urn:mtconnect.org:MTConnectError:2.4">' +
          '<Errors><Error errorCode="OUT_OF_RANGE">Invalid sequence</Error></Errors></MTConnectError>';
      }
      if (from !== null && this.burst) {
        this.burst = false;
        const start = Date.now();
        await delay(150);
        // Both the stop and both tool changes disappear in a current-only poll.
        add(start, 'Execution', 'exec', 'STOPPED');
        add(start + 40, 'ToolNumber', 'tool', 'T2');
        add(start + 80, 'ToolNumber', 'tool', 'T1');
        add(start + 120, 'Execution', 'exec', 'ACTIVE');
        this.output(1);
      }
      const page = from === null
        ? [...new Map(history.map(e => [e.key, e])).values()]
        : history.slice(from - 1, from - 1 + 500);
      const next = from === null ? this.next : from + page.length;
      const body = page.length ? `<DeviceStream name="${id}" uuid="dev-${id}">
        <ComponentStream component="Path" componentId="path1"><Events>
          ${page.map(e => e.xml).join('')}
        </Events></ComponentStream></DeviceStream>` : '';
      return `<MTConnectStreams xmlns="urn:mtconnect.org:MTConnectStreams:2.4" xmlns:shop="urn:shop">
        <Header instanceId="${this.instance}" creationTime="${iso(Date.now())}" firstSequence="${this.first}"
                lastSequence="${history.length}" nextSequence="${next}"/>
        <Streams>${body}</Streams></MTConnectStreams>`;
    }
  };
  function add(at, tag, key, value, subtype) {
    const sub = subtype ? ` subType="${subtype}"` : '';
    history.push({ key, xml: `<${tag} dataItemId="${key}" timestamp="${iso(at)}" sequence="${cnc.next}"${sub}>${value}</${tag}>` });
  }
  cnc.baseline('T1', 0);
  return cnc;
}

test('detached fleet collector preserves short events and resumes each CNC cursor after outages and restart', async () => {
  const m1 = agent('M1', 'O1001'), m2 = agent('M2', 'O1002');
  const agents = [m1, m2];
  let mesState = 'online';
  const badRequests = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/orders') {
      if (mesState === 'offline') {
        res.writeHead(503);
        return res.end();
      }
      const orders = agents.map(m => m.order);
      if (mesState === 'ambiguous') orders.push({ ...m1.order, id: 'LOT-B' });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ orders }));
    }
    const cnc = agents.find(m => url.pathname.startsWith('/' + m.id + '/'));
    const from = Number(url.searchParams.get('from'));
    const sample = cnc && url.pathname === '/' + cnc.id + '/sample';
    const valid = cnc && (sample
      ? Number.isSafeInteger(from) && from >= 1 && url.searchParams.get('count') === '500'
      : url.pathname === '/' + cnc.id + '/current');
    if (req.method !== 'GET' || !valid) {
      badRequests.push(req.method + ' ' + req.url);
      res.writeHead(400);
      return res.end();
    }
    const xml = await cnc.read(sample ? from : null);
    const code = !xml ? 503 : xml.startsWith('<MTConnectError') ? 404 : 200;
    res.writeHead(code, { 'Content-Type': 'application/xml' });
    res.end(xml || '');
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-jcam-fleet-'));
  const config = path.join(dir, 'test-config.json');
  const env = { ...process.env, OPEN_JCAM_DATA_DIR: dir, OPEN_JCAM_FLEET_CONFIG: config };
  delete env.OPEN_JCAM_MES_TOKEN;
  async function fleet(...args) {
    const { stdout } = await run(engine, ['fleet', ...args], { env, timeout: 15000, windowsHide: true });
    return JSON.parse(stdout);
  }
  const machine = (s, cnc) => s.machines.find(m => m.id === cnc.id);
  async function waitFor(description, predicate) {
    const deadline = Date.now() + 25000;
    let status;
    do {
      status = await fleet('status');
      assert.deepEqual(badRequests, []);
      if (predicate(status)) return status;
      await delay(180);
    } while (Date.now() < deadline);
    assert.fail(`Timed out waiting for ${description}. Last fleet status ${JSON.stringify(status)}`);
  }
  let started = false;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    const machines = agents.map(({ id }) => ({ id, current: base + '/' + id + '/current' }));
    // The native validator must also protect files made without the UI.
    started = true;
    for (const bad of [
      [machines[0], { ...machines[1], id: 'M1' }],
      [machines[0], { ...machines[0], id: 'COPY' }],
      [{ id: 'M1', current: base.replace('http://', 'http://test:secret@') + '/M1/current' }],
      Array.from({ length: 33 }, (_, i) => ({ id: 'M' + i, current: base + '/M' + i + '/current' }))
    ]) {
      fs.writeFileSync(config, JSON.stringify({ machines: bad }));
      await assert.rejects(fleet('start'), e => e.code === 2 && !e.stderr.includes('secret'));
    }
    assert.equal((await fleet('status')).running, false);
    assert.equal(m1.seeds + m2.seeds, 0);
    fs.writeFileSync(config, JSON.stringify({
      interval_ms: 500, offline_s: 3, stopped_s: 60, notify: false, mes: base + '/orders',
      machines
    }));
    const cursor = m1.next;
    await fleet('start', config);
    // The launcher has exited. No persistent UI or host process drives these polls.
    const initial = await waitFor('both MES pairings', s => s.running && s.configured && agents.every(cnc =>
      machine(s, cnc)?.status === 'running' && machine(s, cnc).batch === cnc.order.id && cnc.requests.length));
    assert.equal(machine(initial, m1).qty, 0);
    assert.equal(machine(initial, m1).batch_job, m1.order.job);
    assert.equal(machine(initial, m1).batch_digest, m1.order.programs[0].sha256);
    assert.ok(Number.isFinite(machine(initial, m1).batch_active_ms));
    assert.equal(m1.requests[0], cursor);
    m1.burst = true;
    const page = await waitFor('short stop, two tool changes and an idle poll', s =>
      machine(s, m1)?.qty === 1 && m1.requests.at(-1) === m1.next && s.heartbeat > initial.heartbeat);
    const first = machine(page, m1);
    assert.equal(first.status, 'running');
    assert.equal(first.stops, 1);
    assert.equal(first.short_stops, 1);
    assert.equal(first.stop_ms, 120);
    assert.equal(first.changes, 2);
    assert.equal(first.tool, 'T1');
    assert.equal(first.good, 1);
    assert.deepEqual(first.events.filter(e => e.kind === 'tool').reverse().map(e => e.detail),
      ['T1 → T2', 'T2 → T1']);
    assert.equal(machine(page, m2).changes, 0);

    m1.offline = true;
    const beforeOutage = m1.next;
    const outage = await waitFor('M1 offline alert', s => machine(s, m1)?.status === 'offline' &&
      s.alerts.some(a => a.machine === m1.id && a.kind === 'offline' && !a.resolved));
    m1.output(2);
    m2.output(1);
    const other = await waitFor('continued collection on M2', s => machine(s, m2)?.qty === 1);
    assert.equal(machine(other, m1).qty, 1);
    assert.equal(machine(other, m2).status, 'running');
    assert.ok(machine(other, m2).active_ms > machine(outage, m2).active_ms);
    const reconnect = m1.requests.length;
    m1.offline = false;
    const recovered = await waitFor('buffered M1 events and alert resolution', s =>
      machine(s, m1)?.status === 'running' && machine(s, m1).qty === 2 &&
      s.alerts.some(a => a.machine === m1.id && a.kind === 'offline' && a.resolved));
    assert.equal(m1.requests[reconnect], beforeOutage);
    assert.ok(machine(recovered, m1).backfilled >= 2);
    assert.equal(machine(recovered, m1).gap_ms, 0);
    assert.equal(recovered.alerts.filter(a => a.machine === m1.id && a.kind === 'offline').length, 1);

    await fleet('stop');
    await waitFor('worker stop', s => !s.running);
    // A stopped worker may finish its last HTTP read before its next lease check.
    await delay(1000);
    const saved = agents.map(cnc => ({ index: cnc.requests.length, cursor: cnc.next, seeds: cnc.seeds }));
    m1.output(3);
    await fleet('start');
    const restarted = await waitFor('resume from persistent checkpoints', s => s.running &&
      machine(s, m1)?.qty === 3 && agents.every((cnc, i) => cnc.requests.length > saved[i].index &&
        cnc.requests.at(-1) === cnc.next));
    agents.forEach((cnc, i) => {
      assert.equal(cnc.seeds, saved[i].seeds + 1, 'restart verifies the current device identity once');
      assert.equal(cnc.requests[saved[i].index], saved[i].cursor);
    });
    const final = machine(restarted, m1);
    assert.equal(final.good, 3);
    assert.equal(final.changes, 2);
    assert.equal(final.short_stops, 1);
    assert.equal(final.stop_ms, 120);
    assert.equal(final.gap_ms, 0);
    assert.equal(final.events.filter(e => e.kind === 'output').length, 3);
    assert.equal(machine(restarted, m2).qty, 1);

    m1.offline = true;
    await waitFor('second interruption', s => machine(s, m1)?.status === 'offline');
    const from = m1.next, pageIndex = m1.requests.length;
    m1.backlog();
    m1.offline = false;
    const catchup = await waitFor('both buffered pages and an idle poll', s =>
      machine(s, m1)?.status === 'running' && machine(s, m1).qty === 4 && m1.requests.at(-1) === m1.next);
    const replayed = machine(catchup, m1);
    assert.deepEqual(m1.requests.slice(pageIndex, pageIndex + 3), [from, from + 500, from + 503]);
    assert.equal(replayed.backfilled - final.backfilled, 503);
    assert.equal(replayed.good, 4);
    assert.equal(replayed.changes, 4);
    assert.equal(replayed.tool, 'T1');
    assert.equal(replayed.gap_ms, 0);
    assert.deepEqual(m1.outOfRange, []);

    // The lost interval cannot be billed as output or a tool change. The
    // retained tail itself contains exactly one new part and one real change.
    const expired = m1.next;
    m1.expire();
    const salvaged = await waitFor('expired cursor recovery', s => machine(s, m1)?.status === 'running' &&
      machine(s, m1).tool === 'T9' && m1.requests.at(-1) === m1.next);
    const tail = machine(salvaged, m1);
    assert.ok(m1.outOfRange.includes(expired));
    assert.ok(m1.requests.includes(m1.first));
    assert.equal(tail.qty, 5);
    assert.equal(tail.good, 5);
    assert.equal(tail.changes, 5);
    assert.equal(tail.events.find(e => e.kind === 'tool').detail, 'T8 → T9');
    const gaps = tail.events.filter(e => e.kind === 'gap');
    assert.equal(gaps.length, 1);
    assert.ok(gaps[0].detail);
    assert.ok(tail.gap_ms > 0);
    assert.ok(salvaged.alerts.some(a => a.machine === m1.id && a.kind === 'gap'));

    const stale = m1.next;
    m1.reboot();
    const rebooted = await waitFor('new Agent instance and reset sequence', s =>
      machine(s, m1)?.status === 'running' && machine(s, m1).tool === 'T12' && m1.requests.at(-1) === m1.next);
    const fresh = machine(rebooted, m1);
    assert.ok(m1.outOfRange.includes(stale));
    assert.equal(fresh.qty, 5);
    assert.equal(fresh.good, 5);
    assert.equal(fresh.changes, 5);
    assert.ok(fresh.gap_ms > tail.gap_ms);
    const markers = fresh.events.filter(e => e.kind === 'gap');
    assert.equal(markers.length, 2);
    assert.equal(markers[1].detail, gaps[0].detail);
    assert.ok(markers[0].detail);
    assert.notEqual(markers[0].detail, markers[1].detail, 'distinguish restart from buffer expiry');
    m1.output(901);
    const running = await waitFor('counting from the new baseline', s => machine(s, m1)?.good === 6);
    assert.equal(machine(running, m1).qty, 6);
    assert.equal(machine(running, m2).qty, 1);
    assert.equal(machine(running, m2).gap_ms, 0);
    mesState = 'offline';
    m2.output(2);
    const mesDown = await waitFor('CNC counts without MES', s => machine(s, m2)?.qty === 2 &&
      machine(s, m1)?.mes === 'unavailable' && s.alerts.some(a => a.kind === 'mes' && !a.resolved));
    assert.equal(machine(mesDown, m1).batch, null);
    assert.equal(machine(mesDown, m1).batch_digest, null);
    assert.equal(machine(mesDown, m1).batch_active_ms, null);
    mesState = 'ambiguous';
    const conflict = await waitFor('ambiguous M1 and unique M2', s =>
      machine(s, m1)?.mes === 'ambiguous' && machine(s, m2)?.batch === m2.order.id);
    assert.equal(machine(conflict, m1).batch, null);
    mesState = 'online';
    const repaired = await waitFor('unique dispatch restored', s =>
      machine(s, m1)?.batch === m1.order.id && !s.alerts.some(a => a.kind === 'mes' && !a.resolved));
    assert.equal(machine(repaired, m1).qty, 6);
    assert.equal(machine(repaired, m2).qty, 2);
    // Idempotent startup must not launch a second independent set of pollers.
    assert.equal((await fleet('start')).started, repaired.started);
    await fleet('stop');
    await delay(1000);
    // A changed configuration must not silently bind M2's output to the
    // persisted M1 timeline, even if the agents reuse sequence numbers.
    fs.writeFileSync(config, JSON.stringify({ machines: [{ ...machines[1], id: m1.id }] }));
    await fleet('start');
    const swapped = await waitFor('identity mismatch', s => machine(s, m1)?.status === 'offline');
    const rejected = machine(swapped, m1);
    assert.equal(rejected.device, 'M1');
    assert.equal(rejected.qty, 6);
    assert.equal(rejected.changes, 5);
    assert.equal(rejected.events[0].kind, 'offline');
  } finally {
    try {
      if (started) {
        await fleet('stop');
        await delay(1000); // Let the last heartbeat observe the revoked lease before removing the DB.
      }
    } finally {
      server.close();
      server.closeAllConnections();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  }
});
