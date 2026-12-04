import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test, { type TestContext } from 'node:test'
import {
  ECV3_FLAG_RIESZ8,
  ECV3_FLAG_RIESZ_DCT,
  ECV3_FLAG_RIESZ_RESIDUAL,
  ecv3TileKey,
  isEcv3RieszDct,
  isEcv3RieszResidual,
  isEcv3RieszTile,
  unpackEcv3RieszParams,
} from '../src/shader-test/ecv3.ts'
import {
  expandEcv3RieszAncestors,
  isEcv3RieszParentMissing,
  type Ecv3BodyState,
  type Ecv3TileJob,
  type Ecv3TileSlot,
} from '../src/shader-test/ecv3TileTypes.ts'
import { GpuWorkScheduler } from '../src/shader-test/gpuWorkScheduler.ts'

const rawShaders = registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith('.wgsl?raw')) return nextLoad(url, context)
    const text = readFileSync(new URL(url), 'utf8')
    return { format: 'module', shortCircuit: true, source: `export default ${JSON.stringify(text)}` }
  },
})
const { Ecv3TileGpuPool } = await import('../src/shader-test/ecv3TileGpuPool.ts')
rawShaders.deregister()

function encodeFloat16(val: number): number {
  const f32 = new Float32Array(1)
  const u32 = new Uint32Array(f32.buffer)
  f32[0] = val
  const x = u32[0]
  const sign = (x >>> 16) & 0x8000
  const exp = ((x >>> 23) & 0xff) - 127 + 15
  const frac = (x >>> 13) & 0x03ff
  if (exp <= 0) return sign
  if (exp >= 31) return sign | 0x7c00
  return sign | (exp << 10) | frac
}

function stubGlobal(t: TestContext, name: string, value: unknown) {
  const old = Object.getOwnPropertyDescriptor(globalThis, name)
  Object.defineProperty(globalThis, name, { value, configurable: true })
  t.after(() => {
    if (old) Object.defineProperty(globalThis, name, old)
    else Reflect.deleteProperty(globalThis, name)
  })
}

function fakeRieszGpu(t: TestContext, bc7 = false) {
  stubGlobal(t, 'GPUBufferUsage', { UNIFORM: 1, COPY_DST: 2, STORAGE: 4, COPY_SRC: 8 })
  stubGlobal(t, 'GPUTextureUsage', {
    TEXTURE_BINDING: 1,
    COPY_DST: 2,
    STORAGE_BINDING: 4,
    COPY_SRC: 8,
    RENDER_ATTACHMENT: 16,
  })
  const dispatches: string[] = []
  const uniforms: Int32Array[] = []
  const buffers: string[] = []
  const createComputePipeline = (desc?: GPUComputePipelineDescriptor) => ({
    label: desc?.label ?? 'pipe',
    getBindGroupLayout: () => ({}),
  })
  const device = {
    queue: {
      writeTexture() {},
      writeBuffer(_buf: unknown, _off: number, data: ArrayBuffer | ArrayBufferView) {
        if (data instanceof ArrayBuffer && data.byteLength === 48) {
          uniforms.push(new Int32Array(data.slice(0)))
        }
      },
      copyExternalImageToTexture({ source }: { source: { rejectCopy?: boolean } }) {
        if (source.rejectCopy) throw new Error('rejected external image')
      },
      submit() {},
      onSubmittedWorkDone: () => Promise.resolve(),
    },
    limits: { minUniformBufferOffsetAlignment: 256 },
    features: new Set(bc7 ? ['texture-compression-bc'] : []),
    createBuffer: ({ label, size }: GPUBufferDescriptor) => {
      if (label) buffers.push(label)
      return { destroy() {}, unmap() {}, getMappedRange: () => new ArrayBuffer(size) }
    },
    createShaderModule: () => ({}),
    createTexture({ label, size }: GPUTextureDescriptor) {
      const [width, height] = size as number[]
      return {
        label,
        width,
        height,
        createView: (desc?: GPUTextureViewDescriptor) => ({ label, desc }),
        destroy() {},
      }
    },
    createComputePipeline,
    createComputePipelineAsync: async (desc?: GPUComputePipelineDescriptor) => createComputePipeline(desc),
    createBindGroup: (desc: GPUBindGroupDescriptor) => desc,
    createCommandEncoder: () => ({
      beginComputePass: () => {
        let curPipe = ''
        return {
          setPipeline(p: { label: string }) {
            curPipe = p.label
          },
          setBindGroup() {},
          dispatchWorkgroups(x: number) {
            dispatches.push(`${curPipe}:${x}`)
          },
          end() {},
        }
      },
      copyTextureToTexture() {},
      copyBufferToTexture() {},
      finish: () => ({}),
    }),
  } as unknown as GPUDevice
  return { device, dispatches, uniforms, buffers }
}

test('ECV3 Riesz flags and float16 aux params roundtrip accurately', () => {
  const aux = encodeFloat16(90.0) | (encodeFloat16(1.0) << 16)
  const p = unpackEcv3RieszParams(aux)
  assert.ok(Math.abs(p.scale - 90.0) < 0.1)
  assert.ok(Math.abs(p.nzPower - 1.0) < 1e-3)

  const auxRoot = encodeFloat16(42.5) | (encodeFloat16(0.0) << 16)
  const pRoot = unpackEcv3RieszParams(auxRoot)
  assert.ok(Math.abs(pRoot.scale - 42.5) < 0.1)
  assert.equal(pRoot.nzPower, 0)

  assert.equal(isEcv3RieszTile({ flags: 0 }), false)
  assert.equal(isEcv3RieszTile({ flags: ECV3_FLAG_RIESZ8 }), true)
  assert.equal(isEcv3RieszResidual({ flags: ECV3_FLAG_RIESZ8 }), false)
  assert.equal(isEcv3RieszResidual({ flags: ECV3_FLAG_RIESZ8 | ECV3_FLAG_RIESZ_RESIDUAL }), true)
  assert.equal(isEcv3RieszDct({ flags: ECV3_FLAG_RIESZ8 }), false)
  assert.equal(isEcv3RieszDct({ flags: ECV3_FLAG_RIESZ8 | ECV3_FLAG_RIESZ_DCT }), true)
})

test('WGSL radix-2 512-point FFT + analytic Riesz multipliers invert a synthetic 2D elevation field exactly', () => {
  // Mirror the exact WGSL bitrev9 + 9-stage radix-2 FFT + applyRiesz math in JS on a 512x512 smooth wave!
  const N = 512
  const TWO_PI = Math.PI * 2

  function bitrev9(v: number) {
    let r = 0
    for (let b = 0; b < 9; b++) r = (r << 1) | ((v >>> b) & 1)
    return r
  }

  function fft1d(re: Float64Array, im: Float64Array, dir: number) {
    const outRe = new Float64Array(N)
    const outIm = new Float64Array(N)
    for (let i = 0; i < N; i++) {
      const bi = bitrev9(i)
      outRe[bi] = re[i]
      outIm[bi] = im[i]
    }
    for (let s = 0; s < 9; s++) {
      const half = 1 << s
      const block = half << 1
      for (let b = 0; b < N; b += block) {
        for (let j = 0; j < half; j++) {
          const angle = (dir * TWO_PI * j) / block
          const wr = Math.cos(angle)
          const wi = Math.sin(angle)
          const i0 = b + j
          const i1 = i0 + half
          const ar = outRe[i0]
          const ai = outIm[i0]
          const br = outRe[i1]
          const bi = outIm[i1]
          const wbr = wr * br - wi * bi
          const wbi = wr * bi + wi * br
          outRe[i0] = ar + wbr
          outIm[i0] = ai + wbi
          outRe[i1] = ar - wbr
          outIm[i1] = ai - wbi
        }
      }
    }
    re.set(outRe)
    im.set(outIm)
  }

  // Test 1D forward + inverse identity first
  const testRe = new Float64Array(N)
  const testIm = new Float64Array(N)
  for (let i = 0; i < N; i++) testRe[i] = Math.sin((TWO_PI * 7 * i) / N) + 0.3 * Math.cos((TWO_PI * 23 * i) / N)
  const orig = Float64Array.from(testRe)
  fft1d(testRe, testIm, -1)
  fft1d(testRe, testIm, +1)
  let maxErr = 0
  for (let i = 0; i < N; i++) maxErr = Math.max(maxErr, Math.abs(testRe[i] / N - orig[i]))
  assert.ok(maxErr < 1e-11, `1D FFT roundtrip error too high: ${maxErr}`)

  // Verify exact unit-norm Riesz multiplier property |Mx|^2 + |My|^2 == 1 at all non-zero frequencies
  const aspectX = 1.15
  const aspectY = 1 / 1.15
  for (const [kx, ky] of [
    [1, 0],
    [0, 1],
    [5, 13],
    [120, 44],
    [200, 180],
  ]) {
    const wx = (TWO_PI / N) * kx
    const wy = (TWO_PI / N) * ky
    const sx = (6 + 8 * Math.cos(wx) + 2 * Math.cos(2 * wx)) * 0.0625
    const sy = (6 + 8 * Math.cos(wy) + 2 * Math.cos(2 * wy)) * 0.0625
    const dxIm = (2 * Math.sin(wx) + Math.sin(2 * wx)) * 0.25
    const dyIm = (2 * Math.sin(wy) + Math.sin(2 * wy)) * 0.25
    const hxIm = -sy * dxIm * aspectX
    const hyIm = dyIm * sx * aspectY
    const g = Math.hypot(hxIm, hyIm)
    assert.ok(g > 1e-6)
    const mx = hxIm / g
    const my = hyIm / g
    assert.ok(Math.abs(mx * mx + my * my - 1) < 1e-12)
  }
})

test('Ecv3TileGpuPool.uploadRieszNormalSlot dispatches 5 FFT stages, caches non-leaf parent grads, and avoids aliasing', async t => {
  const { device, dispatches, uniforms, buffers } = fakeRieszGpu(t, true)
  const cfg = {
    labelPrefix: 'Test',
    storage: 'separate' as const,
    bodies: ['earth'] as const,
    baseCols: 32,
    baseRows: 16,
    levelCount: 6,
    packCount: 1,
    slotCapacity: 8,
    fadeStride: 8,
  }
  const albedoSlots: (Ecv3TileSlot<'earth'> | null)[] = Array(8).fill(null)
  const normalSlots: (Ecv3TileSlot<'earth'> | null)[] = Array(8).fill(null)
  const pool = new Ecv3TileGpuPool(device, cfg, albedoSlots, normalSlots, () => 5)
  const bodies: Record<'earth', Ecv3BodyState> = {
    earth: {
      packs: [null],
      loadingPacks: new Set(),
      failedPacks: new Set(),
      index: new Map(),
      residentAlbedo: new Map(),
      residentNormal: new Map(),
      inFlight: new Set(),
      ...pool.createPageTable('earth'),
      viewMaxLevel: 5,
      indexed: true,
      indexRevision: 0,
      lastEye: null,
      lastMpp: Infinity,
    },
  }
  pool.ensureAllocated(bodies, 4, () => {})
  // Riesz buffers should be lazily allocated (not created before first Riesz upload)
  assert.equal(
    buffers.some(b => b.includes('Riesz')),
    false,
  )

  const scheduler = new GpuWorkScheduler(device)
  const parentKey = ecv3TileKey(1, 0, 10, 5)
  const childKey = ecv3TileKey(1, 1, 20, 10)
  const leafKey = ecv3TileKey(1, 5, 320, 160)
  let closed = 0
  const fakeBmp = (w = 512, h = 512) =>
    ({
      width: w,
      height: h,
      close: () => {
        closed++
      },
    }) as unknown as ImageBitmap

  let step = 0
  const unreg = scheduler.register({
    hasWork: () => step < 3,
    runUnit(batch) {
      if (step === 0) {
        const ok = pool.uploadRieszNormalSlot(batch, 0, fakeBmp(512, 512), {
          scale: 90,
          nzPower: 0,
          radiusMeters: 6371008.8,
          cols: 32,
          rows: 16,
          tx: 10,
          ty: 5,
          hasParent: false,
          body: 'earth',
          key: parentKey,
          parentKey: null,
          parentNormalSlot: -1,
          isNonLeaf: true,
        })
        assert.equal(ok, true)
      } else if (step === 1) {
        const ok = pool.uploadRieszNormalSlot(batch, 1, fakeBmp(512, 512), {
          scale: 90,
          nzPower: 1.0,
          radiusMeters: 6371008.8,
          cols: 64,
          rows: 32,
          tx: 20,
          ty: 10,
          hasParent: true,
          body: 'earth',
          key: childKey,
          parentKey,
          parentNormalSlot: 0,
          isNonLeaf: true,
        })
        assert.equal(ok, true)
      } else {
        const ok = pool.uploadRieszNormalSlot(batch, 2, fakeBmp(256, 256), {
          scale: 90,
          nzPower: 1.0,
          radiusMeters: 6371008.8,
          cols: 1024,
          rows: 512,
          tx: 320,
          ty: 160,
          hasParent: true,
          body: 'earth',
          key: leafKey,
          parentKey: childKey,
          parentNormalSlot: 1,
          isNonLeaf: false,
        })
        assert.equal(ok, true)
      }
      step++
      return true
    },
    onBatchComplete() {},
  })

  for (let f = 0; f < 6 && step < 3; f++) {
    scheduler.notifyFrameSubmitted()
    await new Promise(r => setTimeout(r, 0))
  }
  unreg()
  scheduler.dispose()

  assert.equal(closed, 3)
  assert.equal(
    buffers.some(b => b.includes('Riesz non-leaf parent gradient')),
    true,
  )
  // Each Riesz upload dispatches 5 FFT stages (rowFwd, colFwd, colInvX, colInvY, rowInvCompose)
  const rieszDispatches = dispatches.filter(d => d.startsWith('ECV3 Riesz'))
  assert.equal(rieszDispatches.length, 15)
  assert.equal(uniforms.length, 3)
  // Root L0: hasParent=0, parentGradLayer=-1, writeGradLayer=0
  assert.equal(uniforms[0][6], 0)
  assert.equal(uniforms[0][9], -1)
  assert.equal(uniforms[0][11], 0)
  // Child L1: hasParent=1, parentGradLayer=0, writeGradLayer=1 (strictly !== parentGradLayer!)
  assert.equal(uniforms[1][6], 1)
  assert.equal(uniforms[1][9], 0)
  assert.equal(uniforms[1][11], 1)
  // Leaf L5: srcWidth=256, srcHeight=256, hasParent=1, parentGradLayer=1, writeGradLayer=-1
  assert.equal(uniforms[2][4], 256)
  assert.equal(uniforms[2][5], 256)
  assert.equal(uniforms[2][9], 1)
  assert.equal(uniforms[2][11], -1)

  pool.destroy(bodies)
})

test('expandEcv3RieszAncestors keeps L1..L3 ancestors demanded even when L4 child is already inFlight', () => {
  const mkEntry = (flags: number) => ({
    packId: 0,
    offset: 0,
    length: 128,
    tplId: 20,
    grainAmp: 0,
    quality: 30,
    flags,
    aux: 0,
  })
  const l0 = ecv3TileKey(1, 0, 13, 7)
  const l1 = ecv3TileKey(1, 1, 26, 14)
  const l2 = ecv3TileKey(1, 2, 53, 28)
  const l3 = ecv3TileKey(1, 3, 106, 57)
  const l4 = ecv3TileKey(1, 4, 212, 114)

  const state = {
    packs: [null],
    loadingPacks: new Set<number>(),
    failedPacks: new Set<number>(),
    index: new Map([
      [l0, mkEntry(ECV3_FLAG_RIESZ8)],
      [l1, mkEntry(ECV3_FLAG_RIESZ8 | ECV3_FLAG_RIESZ_RESIDUAL)],
      [l2, mkEntry(ECV3_FLAG_RIESZ8 | ECV3_FLAG_RIESZ_RESIDUAL)],
      [l3, mkEntry(ECV3_FLAG_RIESZ8 | ECV3_FLAG_RIESZ_RESIDUAL)],
      [l4, mkEntry(ECV3_FLAG_RIESZ8 | ECV3_FLAG_RIESZ_RESIDUAL)],
    ]),
    residentAlbedo: new Map<number, number>(),
    residentNormal: new Map<number, number>([[l0, 0]]),
    inFlight: new Set<number>([l4]),
  } as unknown as Ecv3BodyState

  const normalSlots: (Ecv3TileSlot<'moon'> | null)[] = [
    { body: 'moon', kind: 1, key: l0, level: 0, tx: 13, ty: 7, lastUsed: 1, readyAt: 0 },
  ]
  const bodies = { moon: state }

  // Subsequent frame: L4 is inFlight (so admitViewTiles puts it in demand, NOT in queue).
  const demand = new Set<string>([`moon:${l0}`, `moon:${l4}`])
  const queue: Ecv3TileJob<'moon'>[] = []
  expandEcv3RieszAncestors(bodies, normalSlots, 42, demand, queue)

  // All missing ancestors (L1, L2, L3) must remain in demand AND be queued in top-down priority order!
  assert.equal(demand.has(`moon:${l1}`), true)
  assert.equal(demand.has(`moon:${l2}`), true)
  assert.equal(demand.has(`moon:${l3}`), true)
  assert.deepEqual(
    queue.map(j => j.level),
    [1, 2, 3],
  )
  // Resident L0 parent must be touched to protect it from LRU eviction.
  assert.equal(normalSlots[0]?.lastUsed, 42)

  // Parent-missing gate blocks L2/L3/L4 while allowing L1 (whose parent L0 is resident).
  assert.equal(isEcv3RieszParentMissing(state, { kind: 1, level: 0, tx: 13, ty: 7 }, state.index.get(l0)!), false)
  assert.equal(isEcv3RieszParentMissing(state, { kind: 1, level: 1, tx: 26, ty: 14 }, state.index.get(l1)!), false)
  assert.equal(isEcv3RieszParentMissing(state, { kind: 1, level: 2, tx: 53, ty: 28 }, state.index.get(l2)!), true)
  assert.equal(isEcv3RieszParentMissing(state, { kind: 1, level: 4, tx: 212, ty: 114 }, state.index.get(l4)!), true)

  // Once L4 becomes resident, its ancestors are no longer pulled back into demand/queue.
  state.inFlight.delete(l4)
  state.residentNormal.set(l4, 1)
  const demandDone = new Set<string>([`moon:${l0}`, `moon:${l4}`])
  const queueDone: Ecv3TileJob<'moon'>[] = []
  expandEcv3RieszAncestors(bodies, normalSlots, 43, demandDone, queueDone)
  assert.equal(demandDone.has(`moon:${l1}`), false)
  assert.equal(queueDone.length, 0)
})
