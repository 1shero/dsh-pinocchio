/**
 * Host action metadata: the one list of RPC action names, their op-log
 * summaries and their workspace-cache invalidation scope.
 *
 * `index.js` owns transport and dispatch; this module owns the metadata that is
 * consumed on both sides of dispatch (the unknown-action guard, the op log and
 * the workspace metrics invalidation). Keeping it here is what lets
 * scripts/check-action-catalog.mjs compare the dispatch labels with one list.
 *
 * Pure data and pure functions only: no I/O, no Host services, no state.
 */

/**
 * Complete slash-command line grammar (dsh-commands parseCommand), anchored to
 * the command-name boundary. Shared by `executeSlashCommand`'s parse and the
 * `aiSlashExecute` op-log summary, so the two can never disagree on what a
 * command name is.
 */
export const SLASH_COMMAND_LINE = /^\/([a-z][a-z0-9_-]*)(?=$|[\t\n\r ])/u

/**
 * Every action the Host `dispatch` switch accepts, in switch order so the list
 * stays reviewable. scripts/check-action-catalog.mjs fails when this drifts
 * from index.js (missing, extra or duplicate case label).
 */
export const ACTION_NAMES = Object.freeze([
  'opLog',
  'clientEvents',
  'undo',
  'redo',
  'info',
  'officeToPdf',
  'pdfBytes',
  'clipboardWrite',
  'clipboardRead',
  'historyState',
  'newFolder',
  'newFile',
  'openTerminal',
  'settings',
  'saveSettings',
  'list',
  'rename',
  'paste',
  'trash',
  'trashList',
  'trashRestore',
  'trashDelete',
  'trashEmpty',
  'fileOpStart',
  'fileOpStatus',
  'fileOpCancel',
  'copy',
  'preview',
  'dirWatchPoll',
  'thumb',
  'search',
  'archive',
  'report',
  'sessionList',
  'workspaceList',
  'sessionCreate',
  'sessionPrompt',
  'sessionCancel',
  'sessionUpdateQueue',
  'aiSlashCatalog',
  'aiSlashExecute',
  'sessionState',
  'sessionEvents',
  'sessionFollow',
  'sessionDrain',
  'sessionStop',
  'sessionRename',
  'sessionFork',
  'sessionArchive',
  'sessionUnarchive',
  'sessionPin',
  'sessionUnpin',
  'sessionMoveStart',
  'sessionMoveStatus',
  'sessionMoveCancel',
  'sessionTrash',
  'sessionTrashList',
  'sessionTrashRestore',
  'sessionTrashPurge',
  'sessionTrashEmpty',
  'workspaceState',
  'workspaceMetrics',
  'workspaceCards',
  'workspaceSessions',
  'workspacePreview',
  'workspaceSchedule',
  'workspaceScheduleDetail',
  'workspaceScheduleSettings',
  'workspaceScheduleSettingsSave',
  'workspaceScheduleCacheReset',
  'cardSummaryRequest',
  'workspaceBriefingState',
  'workspaceBriefingRequest',
  'pendingInbox',
  'supervisorChatState',
  'supervisorChatSend',
  'supervisorChatReset',
  'supervisorChatWithdraw',
  'supervisorChatLogReply',
  'supervisorChatSessions',
  'supervisorMemory',
  'supervisorStaleSessions',
  'supervisorOrganizeFiles',
  'sessionUploadImage',
  'sessionUploadFile',
  'sessionAttachment',
  'protocolStatus',
  'questionAnswer',
  'openFile',
  'pickDirectory',
  'changesSummary',
  'thumbSmall',
  'thumbsProbe',
  'iconBatch',
  'icon',
  'modelCatalog',
  'sessionSelectModel',
  'permissionCatalog',
  'permissionState',
  'permissionSet',
  'workspaceRename',
  'workspaceDelete',
  'workspaceCreate',
  'workspaceRelocateInspect',
  'workspaceRelocateStart',
  'workspaceRelocateStatus',
  'workspaceRelocateCancel',
  'balanceGet',
  'balanceRecords',
  'balanceSettingsGet',
  'balanceSettingsSave',
  'balanceAdjustmentsGet',
  'balanceAdjustmentsSave',
  'balanceKeySave',
  'wallpaperList',
  'wallpaperImport',
  'wallpaperDelete',
  'toasterState',
  'toasterSave',
  'toasterPlace',
  'toasterWatch',
  'toasterInspectDrop',
  'toasterEnqueue',
  'toasterControl',
  'toasterOutputs',
  'toasterDock',
  'prismState',
  'prismPreflight',
  'prismGenerate',
  'prismConfig',
  'prismGitDiff',
  'notifState',
  'notifSettingsSave',
  'notifReplySummarize',
  'notifReplyCommit',
  'notifReplyDismiss',
  'notifInteractionSave',
  'notifInteractionDelete',
  'cacheStats',
  'cacheClear',
  'batchRename',
  'archiveList',
  'archiveInspect',
  'diskSpace',
  'statMeta',
  'folderStatsStart',
  'folderStatsStatus',
  'folderStatsCancel',
  'aiTurnSummaryGet',
  'aiTurnSummaryRequest',
  'aiTurnSummaryBatch',
  'aiTurnSummaryCancel',
  'aiTurnDiff',
  'aiTurnSearch',
  'aiTurnSearchHistory',
  'aiUsageLogs',
  'aiSidechatList',
  'aiSidechatForkAndSend',
  'aiSidechatClose',
  'aiSidechatResume',
  'aiSidechatPromote',
  'aiSidechatDelete',
  'aiHeldList',
  'aiHeldCreate',
  'aiHeldUpdate',
  'aiHeldDelete',
  'aiHeldRestore',
  'aiHeldStageForSession',
  'aiHeldCheckRefs',
  'orphanSessionPatrolScan',
  'orphanSessionPatrolTrash',
  'aiPhaseGet',
  'aiPhaseOrganizeHistory',
  'aiPhaseOrganizeStatus',
  'aiPhaseOrganizeCancel',
  'aiPhaseDetectBoundary',
  'aiPhaseSummarizeSpan',
  'aiPhaseSaveManual',
  'aiPhaseRejectCut',
  'upstreamBoardList',
  'upstreamBoardGet',
  'upstreamBoardStart',
  'upstreamBoardExpand',
  'upstreamBoardSynthesize',
  'upstreamBoardAudit',
  'upstreamBoardUpdate',
  'upstreamBoardStatus',
  'upstreamBoardCancel',
  'upstreamBoardClose',
  'upstreamBoardDelete',
  'upstreamDiagGet',
  'upstreamDiagProbe',
  'upstreamResetAll',
])

// Lookup set for hasAction; not exported, so the frozen array is the only
// public vocabulary and cannot be widened by a caller.
const ACTION_NAME_SET = new Set(ACTION_NAMES)

/** True only for a string action name that `dispatch` accepts. */
export function hasAction(action) {
  return typeof action === 'string' && ACTION_NAME_SET.has(action)
}

/**
 * Op-log summary for one action.
 *
 * Never returns the request body: paths are truncated, upload bytes are reduced
 * to their length, and a slash-command line is reduced to its command name.
 * Returns null for unknown actions and for actions with no useful summary;
 * `recordOp` treats null as "no extra fields".
 */
export function summarizeAction(action, body) {
  const source = body && typeof body === 'object' ? body : {}
  const short = (value) => String(value === undefined || value === null ? '' : value).slice(0, 240)
  switch (action) {
    case 'list':
    case 'preview':
    case 'thumb':
    case 'icon':
    case 'info':
      return { path: short(source.path) }
    case 'iconBatch':
      return { count: Array.isArray(source.paths) ? source.paths.length : 0 }
    case 'dirWatchPoll':
      return { count: Array.isArray(source.paths) ? source.paths.length : 0 }
    case 'rename':
      return { path: short(source.path), name: short(source.name) }
    case 'paste':
    case 'trash':
      return {
        target: short(source.target || source.directory || source.dir),
        count: Array.isArray(source.paths) ? source.paths.length : 0,
      }
    case 'trashDelete':
      return {
        count: Array.isArray(source.ids) ? source.ids.length : source.id ? 1 : 0,
      }
    case 'fileOpStart':
      return {
        kind: short(source.kind),
        mode: short(source.mode),
        count: Array.isArray(source.sources)
          ? source.sources.length
          : Array.isArray(source.paths)
            ? source.paths.length
            : Array.isArray(source.ids)
              ? source.ids.length
              : 0,
      }
    case 'fileOpStatus':
    case 'fileOpCancel':
      return { jobId: short(source.jobId) }
    case 'sessionMoveStart':
      return {
        mode: short(source.mode || 'move'),
        count: Array.isArray(source.items)
          ? source.items.length
          : Array.isArray(source.sessionIds)
            ? source.sessionIds.length
            : source.sessionId
              ? 1
              : 0,
        targetWorkspaceId: short(source.targetWorkspaceId || source.workspaceId),
      }
    case 'sessionMoveStatus':
    case 'sessionMoveCancel':
      return { jobId: short(source.jobId) }
    case 'sessionTrash':
    case 'sessionTrashRestore':
    case 'sessionTrashPurge':
      return {
        count: Array.isArray(source.items)
          ? source.items.length
          : Array.isArray(source.sessionIds)
            ? source.sessionIds.length
            : Array.isArray(source.ids)
              ? source.ids.length
              : source.sessionId || source.id
                ? 1
                : 0,
      }
    case 'sessionTrashList':
    case 'sessionTrashEmpty':
      return {}
    case 'newFolder':
    case 'newFile':
      return { dir: short(source.dir || source.directory), name: short(source.name) }
    case 'sessionCreate':
      return { cwd: short(source.cwd) }
    case 'sessionSend':
      return { sessionId: short(source.sessionId), chars: short(source.text || source.message || '').length }
    case 'questionAnswer':
      return {
        sessionId: short(source.sessionId),
        eventId: short(source.eventId),
        answers: Array.isArray(source.answers) ? source.answers.length : 0,
      }
    case 'sessionUpdateQueue':
      return {
        sessionId: short(source.sessionId),
        itemId: short(source.itemId),
        kind: short(source.action && source.action.kind),
      }
    case 'sessionUploadImage':
      // Never record base64 bytes in the op log: size and declared type are
      // enough to diagnose an upload.
      return {
        sessionId: short(source.sessionId),
        name: short(source.name),
        mediaType: short(source.mediaType),
        bytes: String(source.data || '').length,
      }
    case 'sessionUploadFile':
      return {
        sessionId: short(source.sessionId),
        name: short(source.name),
        bytes: String(source.data || '').length,
      }
    case 'clipboardWrite':
      return { bytes: String(source.text || '').length }
    case 'aiSlashCatalog':
      return { sessionId: short(source.sessionId) }
    case 'aiSlashExecute':
      // Never log the whole line: it can carry user text (`/feedback …`).
      return {
        sessionId: short(source.sessionId),
        command: short((SLASH_COMMAND_LINE.exec(String(source.line || '')) || [])[1] || ''),
      }
    case 'workspaceCreate':
      return { path: short(source.path) }
    case 'workspaceRelocateInspect':
      return {
        moves: Array.isArray(source.moves) ? source.moves.length : 0,
        paths: Array.isArray(source.paths) ? source.paths.length : 0,
      }
    case 'workspaceRelocateStart':
      return {
        moves: Array.isArray(source.moves) ? source.moves.length : 0,
      }
    case 'workspaceRelocateStatus':
    case 'workspaceRelocateCancel':
      return { jobId: short(source.jobId) }
    case 'workspacePreview':
      return { workspaceId: short(source.workspaceId) }
    case 'workspaceSchedule':
      // Privacy: never log prompts, replies, titles or search queries.
      return {
        rangeStartMs: Number(source.rangeStartMs) || 0,
        rangeEndMs: Number(source.rangeEndMs) || 0,
        gapMinutes: Number(source.gapMinutes) || 30,
        includeArchived: source.includeArchived !== false,
        hideShortBlocks: source.hideShortBlocks === true,
        includeSidechat: source.includeSidechat === true,
        includeSubagent: source.includeSubagent === true,
        includeInternal: source.includeInternal === true,
      }
    case 'workspaceScheduleDetail':
      return {
        sessionId: short(source.sessionId),
        startSeq: Number(source.startSeq) || 0,
        endSeq: Number(source.endSeq) || 0,
        hasPhaseId: Boolean(source.phaseId),
      }
    case 'workspaceScheduleSettings':
    case 'workspaceScheduleCacheReset':
      return {}
    case 'workspaceScheduleSettingsSave':
      // Privacy: only log rule counts, never user paths or title keywords.
      return {
        hiddenWorkspaceCount: Array.isArray(source.hiddenWorkspaceIds) ? source.hiddenWorkspaceIds.length : 0,
        hiddenPrefixCount: Array.isArray(source.hiddenPathPrefixes) ? source.hiddenPathPrefixes.length : 0,
        hiddenKeywordCount: Array.isArray(source.hiddenTitleKeywords) ? source.hiddenTitleKeywords.length : 0,
        hideInternalByDefault: source.hideInternalByDefault !== false,
      }
    case 'cardSummaryRequest':
      // Privacy: only log workspaceId, optional sessionId and trigger mode, never message text.
      return {
        workspaceId: short(source.workspaceId),
        ...(source.sessionId ? { sessionId: short(source.sessionId) } : {}),
        mode: short(source.mode),
      }
    case 'workspaceBriefingState':
      return {
        workspaceId: short(source.workspaceId),
        ...(source.sessionId ? { sessionId: short(source.sessionId) } : {}),
      }
    case 'workspaceBriefingRequest':
      // Privacy: never log prompt/briefing text.
      return {
        workspaceId: short(source.workspaceId),
        kind: short(source.kind || 'workspace'),
        ...(source.sessionId ? { sessionId: short(source.sessionId) } : {}),
        ...(source.subagentId ? { subagentId: short(source.subagentId) } : {}),
        mode: short(source.mode),
      }
    case 'pendingInbox':
      return {}
    case 'supervisorChatState':
      return { workspaceId: short(source.workspaceId) }
    case 'supervisorChatSend':
      // Privacy: never log prompt text or memory body.
      return {
        workspaceId: short(source.workspaceId),
        mode: short(source.mode || 'chat'),
        refs: Array.isArray(source.refs) ? source.refs.length : 0,
        chars: String(source.text || '').length,
        ...(Array.isArray(source.attachments) && source.attachments.length > 0
          ? { attachments: source.attachments.length }
          : {}),
      }
    case 'supervisorChatReset':
      return { reason: short(source.reason || 'user-reset') }
    case 'supervisorChatWithdraw':
      return { turnId: short(source.turnId), preview: Boolean(source.preview !== false) }
    case 'supervisorChatLogReply':
      return { sessionId: short(source.sessionId), turnId: short(source.turnId) }
    case 'supervisorChatSessions':
      return {
        op: short(source.op || 'list'),
        ...(source.sessionId ? { sessionId: short(source.sessionId) } : {}),
        ...(source.includeArchived === true ? { includeArchived: true } : {}),
      }
    case 'supervisorMemory':
      return {
        op: short(source.op || 'read'),
        scope: short(source.scope || 'global'),
        workspaceId: short(source.workspaceId),
      }
    case 'supervisorStaleSessions':
      return {
        op: short(source.op || 'scan'),
        workspaceId: short(source.workspaceId),
        count: Array.isArray(source.sessionIds) ? source.sessionIds.length : 0,
      }
    case 'supervisorOrganizeFiles':
      return {
        op: short(source.op || 'preview'),
        workspaceId: short(source.workspaceId),
        ops: Array.isArray(source.operations) ? source.operations.length : 0,
      }
    case 'saveSettings':
      return { keys: Object.keys(source.settings || {}).slice(0, 6) }
    case 'officeToPdf':
    case 'pdfBytes':
      return { path: short(source.path) }
    case 'balanceGet':
      return { force: Boolean(source.force) }
    case 'balanceSettingsSave':
      return { keys: Object.keys(source || {}).slice(0, 6) }
    case 'balanceAdjustmentsSave':
      return { day: short(source.day), action: short(source.action || 'save') }
    case 'balanceKeySave':
      return { remove: Boolean(source.remove), hasValue: Boolean(source.keyValue) }
    case 'wallpaperList':
      return {}
    case 'wallpaperImport':
      // Never log raw image base64 data.
      return {
        name: short(source.name),
        mediaType: short(source.mediaType),
        bytes: String(source.data || '').length,
      }
    case 'wallpaperDelete':
      return { id: short(source.id) }
    case 'toasterState':
      return { workspaceKey: short(source.workspaceKey || source.workspacePath) }
    case 'toasterSave':
      // Privacy: never log prompt or script body.
      return { op: short(source.op || 'upsert'), id: short(source.id || (source.toaster && source.toaster.id)) }
    case 'toasterPlace':
      return { op: short(source.op || 'railPrefs'), toasterId: short(source.toasterId) }
    case 'toasterWatch':
      return {
        op: short(source.op),
        toasterId: short(source.toasterId || source.instanceId || source.sourceId),
        folderPath: short(source.folderPath),
      }
    case 'toasterInspectDrop':
      return {
        toasterId: short(source.toasterId),
        count: Array.isArray(source.paths) ? source.paths.length : 0,
      }
    case 'toasterEnqueue':
      return {
        toasterId: short(source.toasterId),
        dedupAction: short(source.dedupAction || 'skip'),
        count: Array.isArray(source.items)
          ? source.items.length
          : Array.isArray(source.paths)
            ? source.paths.length
            : 0,
      }
    case 'toasterControl':
      return { op: short(source.op), toasterId: short(source.toasterId), jobId: short(source.jobId) }
    case 'toasterOutputs':
      return {
        op: short(source.op),
        toasterId: short(source.toasterId),
        count: Array.isArray(source.outputIds)
          ? source.outputIds.length
          : Array.isArray(source.paths)
            ? source.paths.length
            : 0,
      }
    case 'toasterDock':
      return {
        op: short(source.op || 'list'),
        scope: short(source.scope || 'workspace'),
        count: Array.isArray(source.paths) ? source.paths.length : source.path ? 1 : 0,
      }
    case 'prismState':
      return {
        path: short(source.path),
        lensId: short(source.lensId || 'briefing'),
        visible: Array.isArray(source.visiblePaths) ? source.visiblePaths.length : 0,
      }
    case 'prismPreflight':
      return {
        path: short(source.path),
        lensId: short(source.lensId || 'briefing'),
        excluded: Array.isArray(source.excludedPaths) ? source.excludedPaths.length : 0,
      }
    case 'prismGenerate':
      return {
        path: short(source.path),
        lensId: short(source.lensId || 'briefing'),
        ...(source.mode ? { mode: short(source.mode) } : {}),
        presetId: short(source.presetId),
        includeGit: typeof source.includeGit === 'boolean' ? source.includeGit : undefined,
        ...(source.force === true ? { force: true } : {}),
      }
    case 'prismConfig':
      return {
        op: short(source.op || 'listPresets'),
        ...(source.lensId ? { lensId: short(source.lensId) } : {}),
        path: short(source.path),
        id: short(source.id || (source.preset && source.preset.id)),
      }
    case 'prismGitDiff':
      return {
        path: short(source.rootPath || source.path),
        relPath: short(source.relPath),
        commit: short(source.commit),
        ...(source.mode ? { mode: short(source.mode) } : {}),
      }
    case 'pickDirectory':
      return { title: short(source.title), initialPath: short(source.initialPath) }
    case 'notifState':
      return {}
    case 'notifSettingsSave':
      return { keys: Object.keys(source.settings || source || {}).slice(0, 8) }
    case 'notifReplySummarize':
      // Privacy: never log reply body or summary text.
      return {
        sessionId: short(source.sessionId),
        workspaceId: short(source.workspaceId),
        commit: Boolean(source.commit),
      }
    case 'notifReplyCommit':
      return {
        id: short(source.record && source.record.id),
        sessionId: short(source.record && source.record.sessionId),
      }
    case 'notifReplyDismiss':
      return {
        id: short(source.id),
        sessionId: short(source.sessionId),
        count: Array.isArray(source.sessionIds) ? source.sessionIds.length : undefined,
        workspaceKey: short(source.workspaceKey),
        all: Boolean(source.all),
      }
    case 'notifInteractionSave':
      return {
        count: Array.isArray(source.items) ? source.items.length : source.item ? 1 : 0,
        migrate: Boolean(source.migrate),
      }
    case 'notifInteractionDelete':
      return {
        id: short(source.id),
        workspaceKey: short(source.workspaceKey),
        all: Boolean(source.all),
      }
    case 'cacheStats':
    case 'cacheClear':
      return {}
    case 'batchRename':
      return {
        count: Array.isArray(source.items)
          ? source.items.length
          : Array.isArray(source.pairs)
            ? source.pairs.length
            : 0,
      }
    case 'archiveList':
    case 'archiveInspect':
    case 'diskSpace':
      return { path: short(source.path) }
    case 'statMeta':
    case 'folderStatsStart':
      return { count: Array.isArray(source.paths) ? source.paths.length : source.path ? 1 : 0 }
    case 'folderStatsStatus':
    case 'folderStatsCancel':
      return { jobId: short(source.jobId) }
    case 'aiTurnSummaryGet':
      return {
        sessionId: short(source.sessionId),
        count: Array.isArray(source.items) ? source.items.length : 0,
      }
    case 'aiTurnSummaryRequest':
      // Privacy: never log reply body or summary text.
      return {
        sessionId: short(source.sessionId),
        seq: Number.isFinite(Number(source.seq)) ? Math.floor(Number(source.seq)) : 0,
        force: source.force === true,
      }
    case 'aiTurnSummaryBatch':
      return {
        sessionId: short(source.sessionId),
        count: Array.isArray(source.items) ? source.items.length : 0,
        statusOnly: source.statusOnly === true,
      }
    case 'aiTurnSummaryCancel':
      return { sessionId: short(source.sessionId) }
    case 'aiTurnDiff':
      return {
        sessionId: short(source.sessionId),
        seq: Number.isFinite(Number(source.seq)) ? Math.floor(Number(source.seq)) : 0,
        ...(Number.isFinite(Number(source.startSeq)) && Number(source.startSeq) > 0
          ? { startSeq: Math.floor(Number(source.startSeq)) }
          : {}),
        ...(Number.isFinite(Number(source.endSeq)) && Number(source.endSeq) > 0
          ? { endSeq: Math.floor(Number(source.endSeq)) }
          : {}),
        ...(source.commit ? { commit: short(source.commit) } : {}),
        ...(source.fromCommit ? { fromCommit: short(source.fromCommit) } : {}),
        ...(source.toCommit ? { toCommit: short(source.toCommit) } : {}),
        ...(source.mode ? { mode: short(source.mode) } : {}),
      }
    case 'aiTurnSearch':
      // Privacy: never log query text or turn summary content.
      return {
        sessionId: short(source.sessionId),
        count: Array.isArray(source.turnsDigest) ? source.turnsDigest.length : 0,
      }
    case 'aiTurnSearchHistory':
      // Privacy: never log search query text.
      return {
        sessionId: short(source.sessionId),
        op: short(source.op || 'list'),
        ...(source.kind ? { kind: short(source.kind) } : {}),
      }
    case 'aiUsageLogs':
      // Privacy: never log search filter keywords.
      return {
        op: short(source.op || 'list'),
        ...(source.kind ? { kind: short(source.kind) } : {}),
        ...(source.status ? { status: short(source.status) } : {}),
      }
    case 'aiSidechatList':
      return {
        parentSessionId: short(source.parentSessionId),
        all: source.all === true,
      }
    case 'aiSidechatForkAndSend':
      // Privacy: NEVER log prompt text; log ONLY parentSessionId (and optional numeric atSeq).
      return {
        parentSessionId: short(source.parentSessionId),
        ...(Number.isFinite(Number(source.atSeq)) && Number(source.atSeq) > 0
          ? { atSeq: Math.floor(Number(source.atSeq)) }
          : {}),
      }
    case 'aiSidechatClose':
      return {
        sessionId: short(source.sessionId),
        cancelIfBusy: source.cancelIfBusy !== false,
      }
    case 'aiSidechatResume':
      return {
        sessionId: short(source.sessionId),
      }
    case 'aiSidechatPromote':
      return {
        sessionId: short(source.sessionId),
      }
    case 'aiSidechatDelete':
      return {
        all: source.all === true,
        parentSessionId: short(source.parentSessionId),
        count: Array.isArray(source.sessionIds) ? source.sessionIds.length : 0,
      }
    // Privacy: NEVER log held message text, paths, titles, or attachment names/bytes.
    case 'aiHeldList':
      return {}
    case 'aiHeldCreate':
      return {
        hasText: Boolean(typeof source.text === 'string' && source.text.trim()),
        refCount: Array.isArray(source.references) ? source.references.length : 0,
        attachmentCount:
          (Array.isArray(source.blobRefs) ? source.blobRefs.length : 0) +
          (Array.isArray(source.attachments) ? source.attachments.length : 0),
        boundSession: Boolean(source.sessionId),
        boundWorkspace: Boolean(source.workspacePath),
      }
    case 'aiHeldUpdate':
      return {
        id: short(source.id),
        pinned: typeof source.pinned === 'boolean' ? source.pinned : undefined,
        refCount: Array.isArray(source.references) ? source.references.length : undefined,
        addedAttachments:
          (Array.isArray(source.addBlobRefs) ? source.addBlobRefs.length : 0) +
          (Array.isArray(source.addAttachments) ? source.addAttachments.length : 0),
      }
    case 'aiHeldDelete':
      return {
        id: short(source.id),
        soft: source.soft !== false,
      }
    case 'aiHeldRestore':
      return {
        id: short(source.id),
      }
    case 'aiHeldStageForSession':
      return {
        id: short(source.id),
        sessionId: short(source.sessionId),
      }
    case 'aiHeldCheckRefs':
      return {
        count: Array.isArray(source.paths) ? source.paths.length : 0,
      }
    case 'orphanSessionPatrolScan':
      return {}
    case 'orphanSessionPatrolTrash':
      return {
        count: Array.isArray(source.items) ? source.items.length : 0,
      }
    case 'aiPhaseGet':
      return {
        sessionId: short(source.sessionId),
        anchorCount: Array.isArray(source.loadedTurnAnchors) ? source.loadedTurnAnchors.length : 0,
      }
    case 'aiPhaseOrganizeHistory':
      return {
        sessionId: short(source.sessionId),
        scope: short(source.scope || 'auto'),
        includePhases: source.includePhases !== false,
      }
    case 'aiPhaseOrganizeStatus':
    case 'aiPhaseOrganizeCancel':
      return {
        sessionId: short(source.sessionId),
      }
    case 'aiPhaseDetectBoundary':
      return {
        sessionId: short(source.sessionId),
        turnCount: Array.isArray(source.turns) ? source.turns.length : 0,
        lastCutTurn: Number.isFinite(Number(source.lastCutTurn)) ? Math.floor(Number(source.lastCutTurn)) : 0,
      }
    case 'aiPhaseSummarizeSpan':
      return {
        sessionId: short(source.sessionId),
        spanCount: Array.isArray(source.spans) ? source.spans.length : 0,
      }
    case 'aiPhaseSaveManual':
      return {
        sessionId: short(source.sessionId),
        op: short(source.op || 'save'),
        phaseCount: Array.isArray(source.phases) ? source.phases.length : 0,
      }
    case 'aiPhaseRejectCut':
      return {
        sessionId: short(source.sessionId),
        cutAfterSeq: Number.isFinite(Number(source.cutAfterSeq)) ? Math.floor(Number(source.cutAfterSeq)) : 0,
      }
    case 'upstreamBoardList':
      return {
        hasOriginFile: Boolean(source.originFilePath),
      }
    case 'upstreamBoardGet':
    case 'upstreamBoardSynthesize':
    case 'upstreamBoardAudit':
    case 'upstreamBoardStatus':
    case 'upstreamBoardCancel':
    case 'upstreamBoardClose':
    case 'upstreamBoardDelete':
      return {
        boardId: short(source.boardId),
      }
    case 'upstreamBoardStart':
      // Privacy: NEVER log selectedText, originPrompt, contextBefore/After, or raw replies in log.jsonl.
      return {
        boardId: short(source.boardId),
        surface: short(source.originSurface || 'preview'),
        auditEnabled: Boolean(source.auditEnabled),
        extraFileCount: Array.isArray(source.extraFiles) ? source.extraFiles.length : 0,
      }
    case 'upstreamBoardExpand':
      // Privacy: NEVER log userQuestion or node body text in log.jsonl.
      return {
        boardId: short(source.boardId),
        targetNodeId: short(source.targetNodeId),
      }
    case 'upstreamBoardUpdate':
      // Privacy: NEVER log edited title or node text in log.jsonl.
      return {
        boardId: short(source.boardId),
        op: short(source.op || 'patch'),
      }
    case 'upstreamDiagGet':
      // Privacy: NEVER echo diagnostics payload back into public log.jsonl.
      return {
        boardId: short(source.boardId),
      }
    case 'upstreamDiagProbe':
      return {
        hasCwd: Boolean(source.cwd),
      }
    case 'upstreamResetAll':
      return {}
    default:
      return null
  }
}

/**
 * Workspace-cache invalidation scope for an action that can change a
 * workspace's file index:
 *
 * - `paths` — only the paths named by the request/result go stale. The path
 *   collection is deliberately broad: a missed path only means one
 *   TTL-bounded stale read.
 * - `all`  — the mutation can touch paths the request does not name, so every
 *   workspace cache is stale.
 */
export const FILE_MUTATION_SCOPE = Object.freeze({
  newFolder: 'paths',
  newFile: 'paths',
  rename: 'paths',
  batchRename: 'paths',
  paste: 'paths',
  trash: 'paths',
  copy: 'paths',
  archive: 'paths',
  trashRestore: 'all',
  trashDelete: 'all',
  trashEmpty: 'all',
  undo: 'all',
  redo: 'all',
  supervisorOrganizeFiles: 'all',
  supervisorChatWithdraw: 'all',
  toasterOutputs: 'all',
  workspaceRelocateStart: 'all',
})

/** 'paths' | 'all' for a file mutation, null for every other action. */
export function mutationScope(action) {
  return typeof action === 'string' && Object.hasOwn(FILE_MUTATION_SCOPE, action) ? FILE_MUTATION_SCOPE[action] : null
}

/** True when the action can change a workspace's file index. */
export function isFileMutationAction(action) {
  return mutationScope(action) !== null
}
