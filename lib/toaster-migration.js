/**
 * Cold-path one-shot legacy Toaster store migration (v1 / v2 / v3 / v4 -> v5 per-card files).
 *
 * Strictly acyclic: receives pure store primitives from `lib/toaster-store.js`
 * and never imports `lib/toaster-store.js`.
 *
 * Deletion safety:
 * - Writes ALL migrated per-card `toasters/<id>/toaster.json`, `runtime-state.json`,
 *   `placements.json`, and (if staging files moved) `batches.json` atomically FIRST.
 * - ONLY after all writes succeed does it unlink legacy `toasters.json` /
 *   `templates.json` / `instances.json`.
 *
 * Zero module-level mutable state.
 */
import crypto from 'node:crypto'
import { promises as fsp } from 'node:fs'
import path from 'node:path'

const PATH_PLACEHOLDER_RE = /\{\{(?:source_dir|parent_dir|workspace_dir)\}\}/i

function sanitizeHiddenSurfaces(raw, fallbackAll = false) {
  const src = raw && typeof raw === 'object' ? raw : null
  if (!src) {
    const all = Boolean(fallbackAll)
    return { rail: all, topbar: all, folder: all }
  }
  return {
    rail: Boolean(src.rail),
    topbar: Boolean(src.topbar),
    folder: Boolean(src.folder),
  }
}

const TRANSIENT_MIGRATION_FS = new Set(['EPERM', 'EBUSY', 'EAGAIN'])

async function moveFileLossless(srcPath, destPath) {
  await fsp.mkdir(path.dirname(destPath), { recursive: true })
  const delays = [25, 50, 100]
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fsp.rename(srcPath, destPath)
      return
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        const destExists = await fsp.stat(destPath).catch(() => null)
        if (destExists) return
      }
      if (error && error.code === 'EXDEV') {
        const tmpDest = `${destPath}.${process.pid}.${crypto.randomUUID().slice(0, 6)}.tmp`
        await fsp.copyFile(srcPath, tmpDest)
        await fsp.rename(tmpDest, destPath)
        await fsp.unlink(srcPath).catch(() => {})
        return
      }
      if (error && TRANSIENT_MIGRATION_FS.has(error.code) && attempt < delays.length) {
        await new Promise((r) => setTimeout(r, delays[attempt]))
        continue
      }
      throw error
    }
  }
}

async function unlinkIfExists(filePath) {
  const delays = [25, 50, 100]
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fsp.unlink(filePath)
      return true
    } catch (error) {
      if (error && error.code === 'ENOENT') return false
      if (error && TRANSIENT_MIGRATION_FS.has(error.code) && attempt < delays.length) {
        await new Promise((r) => setTimeout(r, delays[attempt]))
        continue
      }
      throw error
    }
  }
}

/**
 * Create pure + IO legacy migrators bound to `toaster-store.js` helpers.
 */
export function createLegacyToasterMigrator(helpers) {
  const {
    allocateManagedOutputDir,
    normalizeSlashPath,
    normalizeWorkspaceKey,
    resolveUniquePath,
    sanitizeFilename,
    sanitizeRailPrefs,
    sanitizeScheduleState,
    sanitizeToaster,
    sanitizeWatchRoute,
    readJsonSafe,
  } = helpers

  /**
   * Losslessly migrate v3 Toaster store data to v4-compatible unified records
   * (also used by v1/v2 upgrade paths before splitting into v5 per-card files):
   * - Explicit `outputMode === 'store'` preserves `storeDir` (`managedOutputDir: false`).
   * - Explicit `outputMode === 'same-dir'` migrates to `outputDir: '{{source_dir}}'` (`managedOutputDir: false`).
   * - Default `'tray'` cards receive managed dirs `<DATA_DIR>/internal-workspace/toaster/<safeName>/`.
   * - Moves existing `staging/` files for `status === 'tray'` outputs into the card's `outputDir`.
   * - Converges `pinned === true` or workspace placements into `railPinned: true`.
   */
  async function migrateStoreToV4({ dataDir, toasters = [], placements = null, batches = null, now } = {}) {
    const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now()
    const wsPlacedIds = new Set()
    const byWs =
      placements && placements.byWorkspace && typeof placements.byWorkspace === 'object' ? placements.byWorkspace : {}
    for (const idList of Object.values(byWs)) {
      if (!Array.isArray(idList)) continue
      for (const id of idList) {
        if (id) wsPlacedIds.add(String(id))
      }
    }

    const allocatedDirs = []
    const nextToasters = []
    for (let idx = 0; idx < (Array.isArray(toasters) ? toasters.length : 0); idx += 1) {
      const raw = toasters[idx]
      if (!raw || typeof raw !== 'object') continue
      const id =
        typeof raw.id === 'string' && raw.id.trim()
          ? raw.id.trim().slice(0, 64)
          : `toaster-${crypto.randomUUID().slice(0, 8)}`
      const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 48) : '未命名面包机'

      let outputDir = typeof raw.outputDir === 'string' ? raw.outputDir.trim() : ''
      let managedOutputDir = Boolean(raw.managedOutputDir)
      if (!outputDir) {
        if (raw.outputMode === 'store' && typeof raw.storeDir === 'string' && raw.storeDir.trim()) {
          outputDir = raw.storeDir.trim().slice(0, 260)
          managedOutputDir = false
        } else if (raw.outputMode === 'same-dir') {
          outputDir = '{{source_dir}}'
          managedOutputDir = false
        } else {
          outputDir = allocateManagedOutputDir(dataDir, name, allocatedDirs)
          managedOutputDir = true
        }
      }
      if (outputDir && !PATH_PLACEHOLDER_RE.test(outputDir)) allocatedDirs.push(outputDir)

      const railPinned = Boolean(raw.railPinned || raw.pinned || wsPlacedIds.has(id))
      const nextRoutes = (Array.isArray(raw.watchRoutes) ? raw.watchRoutes : [])
        .map((r) => {
          if (!r || typeof r !== 'object') return null
          const rOut =
            typeof r.outputDir === 'string' && r.outputDir.trim()
              ? r.outputDir.trim()
              : r.outputMode === 'store' && typeof r.storeDir === 'string' && r.storeDir.trim()
                ? r.storeDir.trim()
                : ''
          return sanitizeWatchRoute(Object.assign({}, r, { outputDir: rOut }), { now: ts })
        })
        .filter(Boolean)

      nextToasters.push(
        sanitizeToaster(
          Object.assign({}, raw, {
            id,
            name,
            outputDir,
            managedOutputDir,
            railPinned,
            pinned: railPinned,
            watchRoutes: nextRoutes,
            order: Number.isFinite(Number(raw.order)) ? Math.floor(Number(raw.order)) : idx,
          }),
          { now: ts, dataDir },
        ),
      )
    }

    const toasterById = new Map(nextToasters.map((t) => [t.id, t]))
    const nextBatches =
      batches && typeof batches === 'object'
        ? JSON.parse(JSON.stringify(batches))
        : { batches: [], notifications: [], seenByToaster: {}, promotedSessions: {} }
    let movedCount = 0

    for (const batch of Array.isArray(nextBatches.batches) ? nextBatches.batches : []) {
      if (!batch || typeof batch !== 'object') continue
      const card = toasterById.get(batch.toasterId)
      if (!card || !card.outputDir || PATH_PLACEHOLDER_RE.test(card.outputDir)) continue
      for (const job of Array.isArray(batch.jobs) ? batch.jobs : []) {
        if (!job || typeof job !== 'object') continue
        const folderName = job.folderName || batch.folderName || ''
        for (const out of Array.isArray(job.outputs) ? job.outputs : []) {
          if (!out || out.status !== 'tray' || !out.path) continue
          let exists = false
          try {
            const st = await fsp.lstat(out.path)
            exists = st.isFile()
          } catch {
            exists = false
          }
          if (!exists) continue
          const targetDir = folderName
            ? path.join(card.outputDir, sanitizeFilename(folderName, 'folder'))
            : card.outputDir
          const desiredName = out.name || path.basename(out.path)
          const destPath = await resolveUniquePath(targetDir, desiredName)
          if (normalizeSlashPath(out.path) !== normalizeSlashPath(destPath)) {
            await moveFileLossless(out.path, destPath)
            out.path = destPath
            out.name = path.basename(destPath)
          }
          out.status = 'stored'
          movedCount += 1
        }
      }
    }

    const nextPlacements =
      placements && typeof placements === 'object'
        ? Object.assign({}, placements, { byWorkspace: {} })
        : { byWorkspace: {}, railPrefs: sanitizeRailPrefs({}), cards: {} }

    return {
      migrated: true,
      toasters: nextToasters,
      placements: nextPlacements,
      batches: nextBatches,
      movedCount,
    }
  }

  /**
   * Detect legacy monolithic files (`toasters.json`, `templates.json`, `instances.json`)
   * when the v5 per-card directory has no cards yet, fold & normalize them,
   * invoke `persistSplit(items, placements, batches)` to atomically write all
   * per-card files + runtime-state + placements, and ONLY THEN unlink legacy files.
   */
  async function migrateLegacyFilesToPerCard({
    dataDir,
    baseDir,
    placementsData = null,
    batchesData = null,
    readBatches,
    persistSplit,
    now,
  }) {
    const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now()
    const toastersFile = path.join(baseDir, 'toasters.json')
    const templatesFile = path.join(baseDir, 'templates.json')
    const instancesFile = path.join(baseDir, 'instances.json')

    const [rawUnified, rawTpl, rawInst] = await Promise.all([
      readJsonSafe(toastersFile, null),
      readJsonSafe(templatesFile, null),
      readJsonSafe(instancesFile, null),
    ])

    const fileVersion = rawUnified ? Number(rawUnified.schemaVersion || rawUnified.version || 0) : 0
    let normalizedItems = null
    let nextPlacements = placementsData
      ? Object.assign({}, placementsData)
      : { byWorkspace: {}, railPrefs: sanitizeRailPrefs({}), cards: {} }
    let migratedBatches = null
    let movedCount = 0
    let migratedFromV2 = false
    let migratedFromV3 = false
    let migratedFromV4 = false
    const legacyFilesToDelete = []

    // Case 1: Legacy v4 monolithic toasters.json
    if (rawUnified && fileVersion >= 4 && Array.isArray(rawUnified.items)) {
      const seenDirs = []
      normalizedItems = rawUnified.items
        .filter((item) => item && typeof item === 'object')
        .map((item, idx) => {
          const clean = sanitizeToaster(Object.assign({ order: idx }, item), {
            now: ts,
            dataDir,
            existingDirs: seenDirs,
          })
          if (clean.outputDir && !PATH_PLACEHOLDER_RE.test(clean.outputDir)) seenDirs.push(clean.outputDir)
          return clean
        })
      normalizedItems.sort((a, b) => a.order - b.order || String(a.id).localeCompare(String(b.id)))
      migratedFromV4 = true
      legacyFilesToDelete.push(toastersFile)
    } else if (rawUnified && fileVersion === 3 && Array.isArray(rawUnified.items)) {
      // Case 2: Legacy v3 monolithic toasters.json
      const curBatches = batchesData || (await readBatches())
      const mig = await migrateStoreToV4({
        dataDir,
        toasters: rawUnified.items,
        placements: placementsData,
        batches: curBatches,
        now: ts,
      })
      normalizedItems = mig.toasters
      nextPlacements = mig.placements
      migratedBatches = mig.batches
      movedCount = mig.movedCount
      migratedFromV3 = true
      legacyFilesToDelete.push(toastersFile)
    } else if ((rawTpl && Array.isArray(rawTpl.items)) || (rawInst && Array.isArray(rawInst.items))) {
      // Case 3: Legacy v2 templates.json + instances.json
      const byId = new Map()
      const seenV2Dirs = []
      const v2ByWs = Object.assign(
        {},
        placementsData && placementsData.byWorkspace && typeof placementsData.byWorkspace === 'object'
          ? placementsData.byWorkspace
          : {},
      )
      for (const tpl of Array.isArray(rawTpl && rawTpl.items) ? rawTpl.items : []) {
        if (!tpl || typeof tpl !== 'object') continue
        const clean = sanitizeToaster(
          Object.assign({}, tpl, { pinned: false, railPinned: false, topbarPinned: false, watchRoutes: [] }),
          { now: ts, dataDir, existingDirs: seenV2Dirs },
        )
        if (clean.outputDir) seenV2Dirs.push(clean.outputDir)
        byId.set(clean.id, clean)
      }
      for (const inst of Array.isArray(rawInst && rawInst.items) ? rawInst.items : []) {
        if (!inst || typeof inst !== 'object') continue
        const parentId =
          inst.templateId && byId.has(inst.templateId)
            ? inst.templateId
            : byId.has(inst.id)
              ? inst.id
              : inst.id || `toaster-${crypto.randomUUID().slice(0, 8)}`
        let target = byId.get(parentId)
        if (!target) {
          target = sanitizeToaster(
            Object.assign({}, inst, {
              id: parentId,
              pinned: false,
              railPinned: false,
              topbarPinned: false,
              watchRoutes: [],
            }),
            { now: ts, dataDir, existingDirs: seenV2Dirs },
          )
          if (target.outputDir) seenV2Dirs.push(target.outputDir)
          byId.set(target.id, target)
        }
        const hidden = sanitizeHiddenSurfaces(inst.hiddenSurfaces, Boolean(inst.stashed))
        if (inst.scope === 'folder' && inst.watch && inst.watch.folderPath) {
          const route = sanitizeWatchRoute(
            Object.assign({}, inst.watch, {
              id: inst.id,
              workspaceKey: inst.workspaceKey,
              workspacePath: inst.workspacePath,
              outputMode: inst.outputMode || 'tray',
              storeDir: inst.storeDir || '',
              hidden: Boolean(inst.stashed || hidden.folder),
            }),
            { now: ts },
          )
          if (route && !target.watchRoutes.some((r) => r.folderKey === route.folderKey)) {
            target.watchRoutes.push(route)
          }
        } else if (inst.scope === 'global' && !inst.stashed && !hidden.rail) {
          target.pinned = true
          target.railPinned = true
        } else if (inst.scope === 'workspace' && inst.workspaceKey && !inst.stashed && !hidden.rail) {
          target.pinned = true
          target.railPinned = true
          const wsKey = normalizeWorkspaceKey(inst.workspaceKey)
          if (wsKey) {
            const list = Array.isArray(v2ByWs[wsKey]) ? v2ByWs[wsKey].slice() : []
            if (!list.includes(target.id)) list.push(target.id)
            v2ByWs[wsKey] = list
          }
        }
        if ((inst.scope === 'topbar' || inst.topbarPinned) && !inst.stashed && !hidden.topbar) {
          target.topbarPinned = true
        }
        if (inst.scheduleState && (!target.scheduleState || !target.scheduleState.lastRunAt)) {
          target.scheduleState = sanitizeScheduleState(inst.scheduleState)
        }
      }
      const curBatches = batchesData || (await readBatches())
      const mig = await migrateStoreToV4({
        dataDir,
        toasters: Array.from(byId.values()),
        placements: Object.assign({}, placementsData, { byWorkspace: v2ByWs }),
        batches: curBatches,
        now: ts,
      })
      normalizedItems = mig.toasters
      nextPlacements = mig.placements
      migratedBatches = mig.batches
      movedCount = mig.movedCount
      migratedFromV2 = true
      legacyFilesToDelete.push(templatesFile, instancesFile)
      if (rawUnified) legacyFilesToDelete.push(toastersFile)
    } else if (rawUnified && Array.isArray(rawUnified.items) && rawUnified.items.length > 0) {
      // Case 4: Legacy v1 toasters.json
      const curBatches = batchesData || (await readBatches())
      const mig = await migrateStoreToV4({
        dataDir,
        toasters: rawUnified.items,
        placements: placementsData,
        batches: curBatches,
        now: ts,
      })
      normalizedItems = mig.toasters
      nextPlacements = mig.placements
      migratedBatches = mig.batches
      movedCount = mig.movedCount
      migratedFromV3 = true
      legacyFilesToDelete.push(toastersFile)
    }

    if (!normalizedItems) {
      return { migrated: false }
    }

    // Write ALL per-card files + runtime-state.json + placements.json (+ batches if moved) BEFORE deleting legacy files.
    const splitResult = await persistSplit({
      items: normalizedItems,
      placements: nextPlacements,
      batches: migratedBatches,
      movedCount,
    })

    // Only unlink legacy monolithic files once every new file is safely on disk.
    for (const legacyFile of Array.from(new Set(legacyFilesToDelete))) {
      await unlinkIfExists(legacyFile)
    }

    return {
      migrated: true,
      toasters: splitResult.toasters,
      placements: splitResult.placements,
      runtimeState: splitResult.runtimeState,
      placementsMutated: true,
      migratedFromV2,
      migratedFromV3,
      migratedFromV4,
      movedCount,
      migratedBatches: migratedBatches || null,
    }
  }

  return {
    migrateStoreToV4,
    migrateLegacyFilesToPerCard,
  }
}
