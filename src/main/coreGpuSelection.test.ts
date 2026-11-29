import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS, newGpu } from './config';
import type { NvGpu } from './nvsmi';

const { queryGpus, start, resolveGpuIds, spawnMiner, listMiners, killByName } = vi.hoisted(() => ({
  queryGpus: vi.fn<() => Promise<NvGpu[]>>(),
  start: vi.fn(async () => null),
  resolveGpuIds: vi.fn<typeof import('./srbDevices').resolveGpuIds>(),
  spawnMiner: vi.fn(),
  listMiners: vi.fn(async () => []),
  killByName: vi.fn(async () => null),
}));

vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: spawnMiner,
}));

vi.mock('./powerLimit', async (importOriginal) => ({
  ...await importOriginal<typeof import('./powerLimit')>(),
  isPowerTaskRegistered: async () => false,
  readPowerLog: () => null,
}));

vi.mock('./catalog', async (importOriginal) => {
  const real = await importOriginal<typeof import('./catalog')>();
  return { ...real, loadCatalog: () => real.loadCatalog(path.join(__dirname, '../../catalog/catalog.json')) };
});

vi.mock('./hardware', async (importOriginal) => {
  const real = await importOriginal<typeof import('./hardware')>();
  return {
    ...real,
    mockHardware: () => ({ ...real.mockHardware(), queryGpus }),
    windowsHardware: {
      queryGpus,
      gpuVendors: async () => ['nvidia'],
      minerStats: async () => { throw new Error('mock miner API unavailable'); },
      runningMiners: listMiners,
      kill: killByName,
    },
  };
});

vi.mock('./minerControl', async (importOriginal) => {
  const real = await importOriginal<typeof import('./minerControl')>();
  return {
    ...real,
    createMinerControl: (...args: Parameters<typeof real.createMinerControl>) => {
      const control = real.createMinerControl(...args);
      return process.env.CRYPTHY_MOCK === '1' ? { ...control, start } : control;
    },
  };
});

vi.mock('./srbDevices', async (importOriginal) => {
  const real = await importOriginal<typeof import('./srbDevices')>();
  resolveGpuIds.mockImplementation(real.resolveGpuIds);
  return { ...real, resolveGpuIds };
});

const display = '00000000:01:00.0';
const spare = '00000000:03:00.0';
const minerControl = { ...DEFAULT_SETTINGS.minerControl, mode: 'direct', exe: 'C:\\Mining\\SRBMiner-MULTI.exe', args: '--api-enable --gpu-id 1,2' } as const;

describe('GPU telemetry and miner control', () => {
  let dataDir: string;
  let core: typeof import('./core');
  let cards: NvGpu[];

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubEnv('CRYPTHY_MOCK', '1');
    vi.stubEnv('CRYPTHY_MOCK_IDLE', '1');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('mock offline')));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crypthy-gpu-selection-'));
    const { mockHardware } = await vi.importActual<typeof import('./hardware')>('./hardware');
    cards = (await mockHardware().queryGpus()).map((gpu, index) => ({
      ...gpu, name: 'RTX 5090', busId: index === 0 ? display : spare, bus: index === 0 ? 1 : 3,
    }));
    queryGpus.mockResolvedValue(cards);
    fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({
      minerControl,
      gpus: [{ ...newGpu(display, 'RTX 5090'), mine: false }, newGpu(spare, 'RTX 5090')],
    }));
  });

  async function initCore() {
    core = await import('./core');
    await core.initCore({
      dataDir, version: '0.0.0', resourcesDir: dataDir,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      notify: vi.fn(), onChange: vi.fn(),
    });
  }

  afterEach(() => {
    core?.stopCore();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('runs only the spare GPU, using the miner device number even when the display GPU is missing from the latest query', async () => {
    await initCore();
    expect(core.buildState().gpus.map(({ id, displayActive }) => [id, displayActive])).toEqual([[display, true], [spare, false]]);
    queryGpus.mockResolvedValue([cards[1]]);
    expect(await core.startMining(async () => true)).toBeNull();
    expect(start).toHaveBeenCalledExactlyOnceWith({ ...minerControl, args: '--api-enable --gpu-id 2' }, undefined);
  });

  it('leaves mining off if current GPU telemetry is unavailable', async () => {
    await initCore();
    queryGpus.mockRejectedValue(new Error('mock nvidia-smi timeout'));
    expect(await core.startMining(async () => true)).toContain('nvidia-smi');
    expect(start).not.toHaveBeenCalled();
  });

  it('leaves mining off when SRBMiner cannot map the selected device', async () => {
    await initCore();
    resolveGpuIds.mockReturnValueOnce({ error: 'GPU mapping is missing' }).mockReturnValueOnce({ error: 'GPU mapping is ambiguous' });
    expect(await core.startMining(async () => true)).toContain('GPU mapping is ambiguous');
    expect(start).not.toHaveBeenCalled();
  });

  it('keeps the configured command line when all GPU switches are on', async () => {
    await initCore();
    expect(await core.setGpuMining(display, true, async () => true)).toBeNull();
    expect(await core.startMining(async () => true)).toBeNull();
    expect(start).toHaveBeenCalledExactlyOnceWith(minerControl, undefined);
  });

  it('keeps GPU identities visible during a sensor timeout and clears them after a successful empty query', async () => {
    await initCore();
    queryGpus.mockRejectedValueOnce(new Error('mock nvidia-smi timeout'));
    await core.poll();
    expect(core.buildState().gpus[0]).toMatchObject({
      id: display, present: true, displayActive: true, telemetryAvailable: false, tempC: null, utilPct: null, powerLimitW: null,
    });

    queryGpus.mockResolvedValueOnce([]);
    await core.poll();
    expect(core.buildState().gpus.every((gpu) => !gpu.present)).toBe(true);

    await core.poll();
    expect(core.buildState().gpus.every((gpu) => gpu.present && gpu.telemetryAvailable)).toBe(true);
  });

  it.runIf(process.platform === 'win32')('stops the exact directly launched miner before checking the process list', async () => {
    vi.stubEnv('CRYPTHY_MOCK', '0');
    const exe = path.join(dataDir, 'SRBMiner-MULTI.exe');
    fs.writeFileSync(exe, '');
    fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ minerControl: { ...minerControl, exe } }));
    const child = Object.assign(new EventEmitter(), {
      unref: vi.fn(),
      killed: false,
      kill: vi.fn(() => {
        child.killed = true;
        queueMicrotask(() => child.emit('exit'));
        return true;
      }),
    });
    spawnMiner.mockImplementationOnce(() => {
      queueMicrotask(() => child.emit('spawn'));
      return child;
    });
    await initCore();
    expect(await core.startMining(async () => true)).toBeNull();
    await core.poll();
    expect(core.buildState().miner.control.canStop).toBe(true);

    listMiners.mockClear();
    expect(await core.stopMining(async () => true)).toBeNull();
    expect(child.kill).toHaveBeenCalledOnce();
    expect(child.kill.mock.invocationCallOrder[0]).toBeLessThan(listMiners.mock.invocationCallOrder[0]);
    expect(killByName).not.toHaveBeenCalled();
  });
});
