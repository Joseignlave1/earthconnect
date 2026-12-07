export const EDITOR_LAYOUT_KEY = 'earth-connect-wgsl-editor-layout'

export type PreviewLayoutTab = { previewFileId: string }
export type AssistantLayoutTab = { assistant: true }
export type DataReferenceLayoutTab = { dataReference: true }
export type LayoutTab = string | PreviewLayoutTab | AssistantLayoutTab | DataReferenceLayoutTab

export type SavedGroupLayout = {
  orientation: 0 | 1
  groups: unknown[]
}

export type SavedEditorLayout = {
  layout: SavedGroupLayout
  groups: { tabs: LayoutTab[]; active?: LayoutTab }[]
  activeGroup: number
}

type StoredGroup = { tabs?: (LayoutTab | null)[]; active?: LayoutTab | null; files?: string[] }

export function isPreviewTab(tab: LayoutTab | undefined): tab is PreviewLayoutTab {
  return typeof tab === 'object' && 'previewFileId' in tab
}

export function isAssistantTab(tab: LayoutTab | undefined): tab is AssistantLayoutTab {
  return typeof tab === 'object' && 'assistant' in tab
}

export function isDataReferenceTab(tab: LayoutTab | undefined): tab is DataReferenceLayoutTab {
  return typeof tab === 'object' && 'dataReference' in tab
}

function isLayoutTab(tab: unknown): tab is LayoutTab {
  if (typeof tab === 'string') return true
  if (typeof tab !== 'object' || tab === null) return false
  return (
    ('previewFileId' in tab && typeof tab.previewFileId === 'string') ||
    ('assistant' in tab && tab.assistant === true) ||
    ('dataReference' in tab && tab.dataReference === true)
  )
}

export function loadSavedEditorLayout(
  activeFileId: string,
): { snapshot: SavedEditorLayout; addPreview: boolean } | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem(EDITOR_LAYOUT_KEY) ?? 'null') as
      | (Omit<SavedEditorLayout, 'groups'> & { groups: StoredGroup[] })
      | null
    if (
      saved &&
      Array.isArray(saved.groups) &&
      saved.groups.length > 0 &&
      Array.isArray(saved.layout?.groups) &&
      Number.isInteger(saved.activeGroup) &&
      (saved.layout.orientation === 0 || saved.layout.orientation === 1)
    ) {
      if (
        saved.groups.every(
          (group): group is StoredGroup & { tabs: (LayoutTab | null)[] } =>
            Array.isArray(group?.tabs) && group.tabs.every(tab => tab === null || isLayoutTab(tab)),
        )
      ) {
        return {
          snapshot: {
            ...saved,
            groups: saved.groups.map(group => ({
              tabs: group.tabs.map(tab => tab ?? { previewFileId: activeFileId }),
              active: group.active === null ? { previewFileId: activeFileId } : group.active,
            })),
          },
          addPreview: false,
        }
      }
      if (
        saved.groups.every(
          (group): group is StoredGroup & { files: string[] } =>
            Array.isArray(group?.files) && group.files.every(file => typeof file === 'string'),
        )
      ) {
        return {
          snapshot: {
            ...saved,
            groups: saved.groups.map(group => ({ tabs: group.files, active: group.active ?? undefined })),
          },
          addPreview: true,
        }
      }
    }
  } catch {
    /* Storage may be unavailable. */
  }
  return undefined
}

export function saveEditorLayout(snapshot: SavedEditorLayout, onlyIfPresent = false) {
  try {
    if (onlyIfPresent && localStorage.getItem(EDITOR_LAYOUT_KEY) === null) return
    localStorage.setItem(EDITOR_LAYOUT_KEY, JSON.stringify(snapshot))
  } catch {
    /* Storage may be unavailable. */
  }
}

export function initialPreviewFileId(files: readonly { id: string }[], activeFileId: string): string | undefined {
  const valid = new Set(files.map(file => file.id))
  const fallback = valid.has(activeFileId) ? activeFileId : undefined
  const saved = loadSavedEditorLayout(activeFileId)
  if (!saved || saved.addPreview) return fallback
  let hadValidPreview = false
  let hadDeletedPreview = false
  for (const group of saved.snapshot.groups) {
    for (const tab of group.tabs) {
      if (!isPreviewTab(tab)) continue
      if (valid.has(tab.previewFileId)) hadValidPreview = true
      else hadDeletedPreview = true
    }
    if (isPreviewTab(group.active) && valid.has(group.active.previewFileId)) {
      return group.active.previewFileId
    }
  }
  // Prewarm the fallback only when every saved preview targeted a deleted file; keep hidden valid previews parked.
  return !hadValidPreview && hadDeletedPreview ? fallback : undefined
}
