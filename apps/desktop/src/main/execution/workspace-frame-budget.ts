import { EXECUTION_MAX_BYTES, EXECUTION_MAX_ENTRIES } from './limits.js';
import { WORKSPACE_FRAME_BYTES, WORKSPACE_MANIFEST_BYTES } from './workspace-transfer.js';

const kinds = new Set(['workspaceBegin', 'workspaceManifest', 'workspaceManifestEnd', 'workspaceChunk', 'workspaceFileEnd', 'workspaceEnd', 'workspaceAck', 'workspaceNeed', 'workspaceAccepted']);
const maxTransfers = 122;
const transferBytes = Math.ceil(EXECUTION_MAX_BYTES / 3) * 4 + 2 * WORKSPACE_MANIFEST_BYTES + EXECUTION_MAX_ENTRIES * 2048 + 8 * 1024 * 1024;
const transferFrames = 4 * EXECUTION_MAX_ENTRIES + Math.ceil(EXECUTION_MAX_BYTES / 65536) + 32;

/** Content has a per-transfer allowance; ordinary output keeps its session cap. */
export class WorkspaceFrameBudget {
  private normalBytes = 0;
  private active: string | undefined;
  private bytes = 0;
  private frames = 0;
  private readonly finished = new Set<string>();
  constructor(private readonly normalLimit = 64 * 1024 * 1024) {}
  accept(frame: Record<string, unknown>, bytes: number) {
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error('execution_frame_limit');
    if (!kinds.has(frame.kind as string)) {
      this.normalBytes += bytes;
      if (this.normalBytes > this.normalLimit) throw new Error('execution_output_limit');
      return;
    }
    const id = frame.transferId;
    if (bytes > WORKSPACE_FRAME_BYTES || typeof id !== 'string' || !id || Buffer.byteLength(id) > 128) throw new Error('workspace_frame_limit');
    if (this.active === undefined) {
      if (this.finished.has(id) || this.finished.size >= maxTransfers) throw new Error('workspace_transfer_limit');
      this.active = id; this.bytes = 0; this.frames = 0;
    }
    if (this.active !== id || (this.bytes += bytes) > transferBytes || ++this.frames > transferFrames) throw new Error('workspace_transfer_limit');
    if (frame.kind === 'workspaceEnd' || frame.kind === 'workspaceAccepted') { this.finished.add(id); this.active = undefined; }
  }
}
