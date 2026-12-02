import { checkedGpu } from './gpu.ts'
import { SCORE_SHADER_FIELDS } from './custom-shader.ts'
import type { ChunkLayout, ScoreLayout } from './layout.ts'
import type { FieldEncoding } from './manifest.ts'
import { sourceCodeWGSL } from './scoring.ts'

export type ScoreShaderFieldName = (typeof SCORE_SHADER_FIELDS)[number]['name']
/** Decoded measurement and coverage fields of one Earth cell; null where the source has no data. */
export type EarthCellValues = Readonly<Record<ScoreShaderFieldName, number | null>>

/** Upper bound for one readCells call; the readback stays a few tens of KB. */
export const MAX_CELL_READS = 256

const workgroupSize = 64
const paramsBytes = 16

/** Raw source codes for the requested rows of one chunk; code 0 means missing data. */
export const readCellsWGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read> packedInput: array<u32>;
@group(0) @binding(1) var<storage, read> requests: array<u32>;
@group(0) @binding(2) var<storage, read_write> codes: array<u32>;
// first request slot, request count, chunk rows, packed fields
@group(0) @binding(3) var<uniform> params: vec4u;
${sourceCodeWGSL}
@compute @workgroup_size(${workgroupSize})
fn readCells(@builtin(global_invocation_id) id: vec3u) {
  let fields = params.w;
  let request = id.x / fields;
  if (request >= params.y) { return; }
  let field = id.x % fields;
  let slot = params.x + request;
  codes[slot * fields + field] = sourceCode(params.z, field, requests[slot]);
}
`

export type CellReadGroup = Readonly<{ chunk: number; first: number; count: number }>
export type CellReadPlan = Readonly<{
  /** Row within its chunk for each request slot, grouped by chunk. */
  rows: Uint32Array<ArrayBuffer>
  groups: readonly CellReadGroup[]
  /** Request slot of each input address, or null for an address outside the dataset. */
  slots: readonly (number | null)[]
}>

/** Group valid addresses by chunk so each chunk's packed input is bound once. */
export function planCellReads(layout: Pick<ScoreLayout, 'locate'>, addresses: readonly number[]): CellReadPlan {
  if (addresses.length > MAX_CELL_READS) {
    throw new RangeError(`readCells accepts at most ${MAX_CELL_READS} addresses per call.`)
  }
  const byChunk = new Map<number, { input: number; row: number }[]>()
  for (const [input, address] of addresses.entries()) {
    const located = layout.locate(address)
    if (!located) continue
    const requests = byChunk.get(located.chunk) ?? []
    requests.push({ input, row: located.row })
    byChunk.set(located.chunk, requests)
  }
  const rows: number[] = []
  const groups: CellReadGroup[] = []
  const slots: (number | null)[] = addresses.map(() => null)
  for (const [chunk, requests] of [...byChunk.entries()].sort(([a], [b]) => a - b)) {
    groups.push({ chunk, first: rows.length, count: requests.length })
    for (const { input, row } of requests) {
      slots[input] = rows.length
      rows.push(row)
    }
  }
  return { rows: Uint32Array.from(rows), groups, slots }
}

/**
 * Decode source codes with the same float32 formula as the score lookup table. Columns are in
 * manifest order; a shader field absent from the manifest is null, as NO_DATA in WGSL.
 */
export function decodeCellCodes(
  codes: Uint32Array,
  columns: readonly Readonly<{ name: string; encoding: FieldEncoding }>[],
  slots: readonly (number | null)[],
): (EarthCellValues | null)[] {
  const columnIndex = new Map(columns.map(({ name }, index) => [name, index]))
  return slots.map(slot => {
    if (slot === null) return null
    const cell = {} as Record<ScoreShaderFieldName, number | null>
    for (const { name } of SCORE_SHADER_FIELDS) {
      const column = columnIndex.get(name)
      const code = column === undefined ? 0 : codes[slot * columns.length + column]
      if (column === undefined || code === 0) {
        cell[name] = null
        continue
      }
      const { origin, denominator } = columns[column].encoding
      cell[name] = Math.fround((code - origin) / denominator)
    }
    return Object.freeze(cell)
  })
}

type ResidentInput = ChunkLayout & { packedInput: GPUBuffer }

/** Small selective readback of packed Earth fields; it never copies whole chunks to JavaScript. */
export function createCellReader(
  device: GPUDevice,
  layout: Pick<ScoreLayout, 'locate'>,
  columns: readonly Readonly<{ name: string; encoding: FieldEncoding }>[],
  activeWork: () => readonly ResidentInput[],
) {
  let pipeline: GPUComputePipeline | undefined

  function getPipeline() {
    return (pipeline ??= device.createComputePipeline({
      label: 'Earth Score cell readback',
      layout: 'auto',
      compute: {
        module: device.createShaderModule({ label: 'Earth Score cell readback', code: readCellsWGSL }),
        entryPoint: 'readCells',
      },
    }))
  }

  return async function readCells(addresses: readonly number[], signal?: AbortSignal) {
    signal?.throwIfAborted()
    const residents = activeWork()
    const plan = planCellReads(layout, addresses)
    if (!plan.rows.length) return plan.slots.map(() => null)
    const fields = columns.length
    const codeBytes = plan.rows.length * fields * Uint32Array.BYTES_PER_ELEMENT
    const stride = Math.max(paramsBytes, device.limits.minUniformBufferOffsetAlignment)
    const owned: GPUBuffer[] = []
    const buffer = (label: string, size: number, usage: number) => {
      const created = device.createBuffer({ label, size, usage })
      owned.push(created)
      return created
    }
    try {
      const mapped = await checkedGpu(
        device,
        () => {
          const compute = getPipeline()
          const requests = buffer(
            'Cell readback rows',
            plan.rows.byteLength,
            GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
          )
          device.queue.writeBuffer(requests, 0, plan.rows)
          const params = new Uint32Array((stride / 4) * plan.groups.length)
          plan.groups.forEach(({ chunk, first, count }, index) => {
            params.set([first, count, residents[chunk].rows, fields], (index * stride) / 4)
          })
          const uniforms = buffer(
            'Cell readback params',
            params.byteLength,
            GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
          )
          device.queue.writeBuffer(uniforms, 0, params)
          const codes = buffer('Cell readback codes', codeBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC)
          const staging = buffer('Cell readback staging', codeBytes, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ)
          const encoder = device.createCommandEncoder({ label: 'Read Earth cells' })
          const pass = encoder.beginComputePass()
          pass.setPipeline(compute)
          for (const [index, { chunk, count }] of plan.groups.entries()) {
            pass.setBindGroup(
              0,
              device.createBindGroup({
                layout: compute.getBindGroupLayout(0),
                entries: [
                  { binding: 0, resource: { buffer: residents[chunk].packedInput } },
                  { binding: 1, resource: { buffer: requests } },
                  { binding: 2, resource: { buffer: codes } },
                  { binding: 3, resource: { buffer: uniforms, offset: index * stride, size: paramsBytes } },
                ],
              }),
            )
            pass.dispatchWorkgroups(Math.ceil((count * fields) / workgroupSize))
          }
          pass.end()
          encoder.copyBufferToBuffer(codes, 0, staging, 0, codeBytes)
          device.queue.submit([encoder.finish()])
          return staging
        },
        'Reading Earth cells',
      )
      // Destroying the staging buffer rejects a pending map, so cancellation settles promptly.
      const cancel = () => mapped.destroy()
      signal?.addEventListener('abort', cancel, { once: true })
      try {
        await mapped.mapAsync(GPUMapMode.READ)
        signal?.throwIfAborted()
        const codes = new Uint32Array(mapped.getMappedRange().slice(0))
        mapped.unmap()
        return decodeCellCodes(codes, columns, plan.slots)
      } catch (error) {
        signal?.throwIfAborted()
        throw error
      } finally {
        signal?.removeEventListener('abort', cancel)
      }
    } finally {
      for (const created of owned) created.destroy()
    }
  }
}
