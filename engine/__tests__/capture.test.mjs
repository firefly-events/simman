import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseScenario } from '../scenario.mjs';
import { native, runFlow } from '../flow-runner.mjs';

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

function fakePage(sink, size = { width: 1280, height: 800 }) {
  let viewport = { ...size };
  return {
    viewportSize: () => viewport,
    setViewportSize: async (next) => { viewport = next; sink.push({ op: 'viewport', ...next }); },
    evaluate: async () => {},
    screenshot: async (o) => { sink.push({ op: 'screenshot', fullPage: o?.fullPage, viewport: { ...viewport } }); return PNG; },
    goto: async () => {},
    waitForLoadState: async () => {},
    waitForTimeout: async () => {},
    on: () => {},
    off: () => {},
  };
}

const scenarioWith = (doStep) => `id: cap\nsteps:\n  - action: capture home\n    expected: home is captured\n    do: ${JSON.stringify(doStep)}\n`;

// ── authoring ─────────────────────────────────────────────────────────────────

test('a capture step compiles to a native capture act with its name and size', () => {
  const { overlay } = parseScenario(scenarioWith({ capture: 'home-calendar', width: 412, height: 915 }));
  assert.deepEqual(overlay.steps[0], { how: 'native', act: 'capture', args: { name: 'home-calendar', width: 412, height: 915 } });
});

test('a capture name must be a kebab screen name', () => {
  for (const name of ['Home', '../x', '', 'a b', '-lead']) {
    assert.throws(() => parseScenario(scenarioWith({ capture: name })), /capture needs a screen name/, name);
  }
});

test('a capture size must be an integer from 200 to 4000', () => {
  for (const width of [199, 4001, 41.5, '412']) {
    assert.throws(() => parseScenario(scenarioWith({ capture: 'home', width })), /width must be an integer from 200 to 4000/, String(width));
  }
});

// ── native ────────────────────────────────────────────────────────────────────

test('capture sets the viewport, then saves a full-page PNG named by the step', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'simman-capture-'));
  try {
    const sink = [];
    const out = await native(fakePage(sink), { act: 'capture', args: { name: 'home', width: 412, height: 915 } }, { capturesDir: join(dir, 'shots') });
    assert.equal(out.capture, join(dir, 'shots', 'home.png'));
    assert.deepEqual(readFileSync(out.capture), PNG);
    assert.deepEqual(sink.at(-1), { op: 'screenshot', fullPage: true, viewport: { width: 412, height: 915 } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('capture keeps the current viewport when no size is given, and keeps the other side when one is', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'simman-capture-'));
  try {
    const sink = [];
    await native(fakePage(sink), { act: 'capture', args: { name: 'plain' } }, { capturesDir: dir });
    assert.ok(!sink.some((s) => s.op === 'viewport'), 'no viewport change without a size');
    await native(fakePage(sink), { act: 'capture', args: { name: 'wide', width: 1280 } }, { capturesDir: dir });
    assert.deepEqual(sink.find((s) => s.op === 'viewport'), { op: 'viewport', width: 1280, height: 800 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('capture without a captures directory throws instead of writing anywhere', async () => {
  await assert.rejects(native(fakePage([]), { act: 'capture', args: { name: 'home' } }, {}), /captures directory/);
});

// ── runFlow ───────────────────────────────────────────────────────────────────

test('a capture step passes on its file, records the path, and never asks the vision verifier', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'simman-capture-'));
  try {
    const { scenario, overlay } = parseScenario(scenarioWith({ capture: 'home', width: 412, height: 915 }));
    // No provider is configured: a verify call would fail the step.
    const report = await runFlow(fakePage([]), scenario, overlay, { capturesDir: dir, verify: { provider: 'none-configured' } });
    assert.equal(report.flowPassed, true, JSON.stringify(report.steps));
    assert.equal(report.steps[0].capture, join(dir, 'home.png'));
    assert.equal(report.steps[0].why, 'capture written');
    assert.ok(existsSync(join(dir, 'home.png')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a capture step with no captures directory fails, and the flow does not pass', async () => {
  const { scenario, overlay } = parseScenario(scenarioWith({ capture: 'home' }));
  const report = await runFlow(fakePage([]), scenario, overlay, {});
  assert.equal(report.flowPassed, false);
  assert.match(report.steps[0].actError, /captures directory/);
  assert.equal(report.steps[0].capture, undefined);
});

test('a capture step does not pass when the output path cannot be written', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'simman-capture-blocked-'));
  try {
    const notDirectory = join(dir, 'file');
    writeFileSync(notDirectory, 'occupied');
    const { scenario, overlay } = parseScenario(scenarioWith({ capture: 'home' }));
    const report = await runFlow(fakePage([]), scenario, overlay, { capturesDir: join(notDirectory, 'shots') });
    assert.equal(report.flowPassed, false);
    assert.equal(report.steps[0].capture, undefined);
    assert.equal(report.steps[0].pass, false);
    assert.match(report.steps[0].actError, /ENOTDIR|not a directory/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a truth signal cannot report a native capture pass when no file was written', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'simman-capture-truth-'));
  try {
    const notDirectory = join(dir, 'file');
    writeFileSync(notDirectory, 'occupied');
    const { scenario, overlay } = parseScenario(scenarioWith({ capture: 'home' }));
    overlay.steps[0].truth = { kind: 'network', match: '/present' };
    const page = fakePage([]);
    page.on = (_event, callback) => callback({ url: () => '/present', method: () => 'GET' });
    const report = await runFlow(page, scenario, overlay, { capturesDir: join(notDirectory, 'shots') });
    assert.equal(report.steps[0].truth, true);
    assert.equal(report.steps[0].pass, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── the viewport option ───────────────────────────────────────────────────────

/** A PNG header of the given size (enough for a size check; no image decoder runs). */
function sizedPng(width, height) {
  const buf = Buffer.alloc(24);
  PNG.copy(buf);
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}
const pngSize = (buf) => ({ width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) });

/** A page whose document is 3000 px tall: a full-page shot is that tall, a viewport shot is the viewport. */
function sizedPage(sink, size = { width: 390, height: 844 }) {
  const page = fakePage(sink, size);
  page.screenshot = async (o = {}) => {
    const viewport = page.viewportSize();
    sink.push({ op: 'screenshot', fullPage: o.fullPage, viewport: { ...viewport } });
    return sizedPng(viewport.width, o.fullPage ? 3000 : viewport.height);
  };
  return page;
}

test('a capture step with viewport: true compiles to a capture act with the option', () => {
  const { overlay } = parseScenario(scenarioWith({ capture: 'home', viewport: true }));
  assert.deepEqual(overlay.steps[0], { how: 'native', act: 'capture', args: { name: 'home', viewport: true } });
  const off = parseScenario(scenarioWith({ capture: 'home', viewport: false }));
  assert.deepEqual(off.overlay.steps[0], { how: 'native', act: 'capture', args: { name: 'home' } });
});

test('the viewport option is refused together with a width or a height, and when it is not a boolean', () => {
  for (const extra of [{ width: 412 }, { height: 915 }, { width: 412, height: 915 }]) {
    assert.throws(() => parseScenario(scenarioWith({ capture: 'home', viewport: true, ...extra })), /viewport: true or a width\/height, not both/, JSON.stringify(extra));
  }
  for (const viewport of ['true', 1, null]) {
    assert.throws(() => parseScenario(scenarioWith({ capture: 'home', viewport })), /viewport must be true or false/, String(viewport));
  }
});

test('capture with the viewport option writes a viewport-sized PNG and leaves the viewport size unchanged', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'simman-capture-'));
  try {
    const sink = [];
    const page = sizedPage(sink);
    const before = { ...page.viewportSize() };
    const out = await native(page, { act: 'capture', args: { name: 'home', viewport: true } }, { capturesDir: dir });
    assert.deepEqual(pngSize(readFileSync(out.capture)), before, 'the PNG is not the size of the viewport');
    assert.deepEqual(page.viewportSize(), before, 'the viewport size changed');
    assert.ok(!sink.some((s) => s.op === 'viewport'), 'the viewport was set');
    assert.deepEqual(sink.at(-1), { op: 'screenshot', fullPage: false, viewport: before });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('capture without the option still writes a full-page PNG', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'simman-capture-'));
  try {
    const page = sizedPage([]);
    const out = await native(page, { act: 'capture', args: { name: 'full' } }, { capturesDir: dir });
    assert.deepEqual(pngSize(readFileSync(out.capture)), { width: 390, height: 3000 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the native act refuses the viewport option with a size before it touches the page', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'simman-capture-'));
  try {
    const sink = [];
    await assert.rejects(native(sizedPage(sink), { act: 'capture', args: { name: 'x', viewport: true, width: 500 } }, { capturesDir: dir }), /not both/);
    assert.deepEqual(sink, [], 'the viewport or a screenshot was touched');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a scenario with a viewport capture and a full-page capture writes one of each kind in runFlow', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'simman-capture-'));
  try {
    const text = 'id: cap\nsteps:\n'
      + '  - { action: view, expected: stored, do: { capture: home-viewport, viewport: true } }\n'
      + '  - { action: full, expected: stored, do: { capture: home-full } }\n';
    const { scenario, overlay } = parseScenario(text);
    const page = sizedPage([]);
    const report = await runFlow(page, scenario, overlay, { capturesDir: dir, verify: { provider: 'none-configured' } });
    assert.equal(report.flowPassed, true, JSON.stringify(report.steps));
    assert.deepEqual(pngSize(readFileSync(join(dir, 'home-viewport.png'))), { width: 390, height: 844 });
    assert.deepEqual(pngSize(readFileSync(join(dir, 'home-full.png'))), { width: 390, height: 3000 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
