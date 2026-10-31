import { createHash } from 'node:crypto'
import type { SleepRecord } from '../src/types/sleep.ts'
import type { CanonicalSleepProcessingResult } from './canonicalSleep.ts'
import { getCanonicalRecordId } from './sleepBlocks.ts'
import type { ProcessedSnapshotContent } from './snapshot.ts'

/** A reproducible normalized input bundle, with original raw provenance retained in evidence.json. */
export function comparisonSnapshot(records: SleepRecord[], result: CanonicalSleepProcessingResult, warnings: string[]) {
  const inputText = JSON.stringify(records)
  const sha256 = createHash('sha256').update(inputText).digest('hex')
  const sourceFileId = `normalized-${sha256}`
  const integrations = new Map(result.integration.recordIntegrations.map(r => [r.recordId, r]))
  const sleepRecords = records.map(r => {
    const recordId = getCanonicalRecordId(r), decision = integrations.get(recordId)
    return { ...r, recordId, sourceFileId, integrationStatus: decision?.status ?? 'ignored',
      integrationReasonCode: decision?.reasonCode ?? 'not_part_of_sleep_block' }
  })
  const overlaps = result.overlaps.map(o => {
    const decisions = result.integration.blockDecisions.filter(d => o.blockIds.includes(d.blockId))
    const decision = decisions.find(d => d.status === 'excluded_duplicate') ?? decisions.find(d => d.status === 'pending_overlap') ?? decisions[0]
    return { ...o, recordOrBlockIds: o.blockIds, resolution: decision?.status ?? 'adopted', reasonCode: decision?.reasonCode ?? 'independent' }
  })
  const content: ProcessedSnapshotContent = {
    inputFiles: [{ sourceFileId, relativePath: 'normalized-input.json', fileName: 'normalized-input.json',
      size: Buffer.byteLength(inputText), modifiedAt: null, sha256, format: 'canonical_sleep', status: 'processed',
      processedRecordCount: records.length, rejectedRowCount: 0, warningCount: warnings.length }],
    sleepRecords, sleepBlocks: result.blocks, sleepDays: result.sleepDays, overlaps,
    sourceSummaries: [...new Set(records.map(r => r.sourceKey))].sort().map(sourceKey => ({ sourceKey,
      recordCount: sleepRecords.filter(r => r.sourceKey === sourceKey).length,
      adoptedRecordCount: sleepRecords.filter(r => r.sourceKey === sourceKey && r.integrationStatus === 'adopted').length,
      excludedDuplicateCount: sleepRecords.filter(r => r.sourceKey === sourceKey && r.integrationStatus === 'excluded_duplicate').length,
      fullDuplicateCount: overlaps.filter(o => o.sourceKeys.includes(sourceKey!) && o.kind === 'full_duplicate_candidate').length,
      partialOverlapCount: overlaps.filter(o => o.sourceKeys.includes(sourceKey!) && o.kind === 'partial_overlap_candidate').length,
      warningCodes: [] })),
    healthMetrics: [], diagnostics: { status: 'warning', inputFileCount: 1, processedFileCount: 1, failedFileCount: 0,
      sleepRecordCount: records.length, rejectedRowCount: 0, warningCount: warnings.length, warnings,
      purpose: 'isolated-comparison', normalizedPointsStoredSeparately: true },
  }
  return { content, inputText }
}
