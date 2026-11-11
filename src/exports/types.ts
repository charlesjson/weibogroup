/** Wire types shared by the export queue and its browser clients. */
export type ExportJobStatus = 'queued' | 'running' | 'ready' | 'failed';

export interface ExportJobResult {
  messageCount: number;
  truncated: boolean;
  rowLimit?: number;
  assetCount?: number;
  failedAssetCount?: number;
}

export interface ExportJob {
  id: string;
  kind: 'messages' | 'user';
  accountId: string;
  groupId: string;
  format: string;
  status: ExportJobStatus;
  createdAt: number;
  finishedAt: number | null;
  expiresAt: number | null;
  filename: string | null;
  contentType: string | null;
  size: number | null;
  errorCode: string | null;
  /** Absent on older persisted jobs whose renderer did not record coverage. */
  result?: ExportJobResult;
}
