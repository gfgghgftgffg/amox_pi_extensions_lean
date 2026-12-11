import type {
  BoundaryContextPreview,
  ContextEvent,
  ExtensionAPI,
  ExtensionContext,
  ProjectedSessionEntry,
  SessionBoundaryDraft,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { MemoryProposal, MemoryReceipt, MemoryRow } from "./memory.ts";

export interface HostPolicy {
  modelKey?: string;
  mode: "off" | "on" | "ask";
  manageCompaction?: boolean;
  workingSetTokens?: number;
  threshold: boolean;
  perToolRun: boolean;
  toolTurnInterval: number;
  thresholdTokens: number;
  targetTokens?: number;
}

export interface HostSnapshot {
  ctx: ExtensionContext;
  branch: readonly SessionEntry[];
  projection: readonly ProjectedSessionEntry[];
  drafts: readonly SessionBoundaryDraft[];
}

export interface HostProposal {
  id: string;
  needsReview: boolean;
  recovering?: boolean;
}

export interface HostMemory {
  publish(snapshot: HostSnapshot, visibleIds?: ReadonlySet<string>): { path: string; proposalPath: string; protocol: string; scope: string; rangeView?: string; rows: readonly MemoryRow[]; receipts: readonly MemoryReceipt[]; newReceiptIds: readonly string[]; hasOpenProposal: boolean };
  submit(snapshot: HostSnapshot, proposal: MemoryProposal): void;
  collect(snapshot: HostSnapshot, response?: { line: string; editableIds: ReadonlySet<string> }): HostProposal | undefined;
  stage(proposal: HostProposal, snapshot: HostSnapshot, check?: (drafts: readonly SessionBoundaryDraft[]) => void): readonly SessionBoundaryDraft[];
  armRecovery(snapshot: HostSnapshot): Promise<boolean>;
  rejectOverflowedRecovery(snapshot: HostSnapshot): void;
  recoveryArmed?(ctx: ExtensionContext): boolean;
  recoverContext(snapshot: HostSnapshot, messages: ContextEvent["messages"], matches: Map<ContextEvent["messages"][number], string>): ContextEvent["messages"] | undefined;
}

export interface HostAdapters {
  policy(ctx: ExtensionContext): HostPolicy;
  memory: HostMemory;
  review?(proposal: HostProposal, snapshot: HostSnapshot): Promise<boolean>;
}

export function hostSnapshot(ctx: ExtensionContext, preview?: BoundaryContextPreview, drafts: readonly SessionBoundaryDraft[] = []): HostSnapshot {
  return {
    ctx,
    branch: ctx.sessionManager.getBranch(),
    projection: preview?.contextEntries ?? ctx.sessionManager.buildSessionProjection().entries,
    drafts,
  };
}

export function isDelegated(env = process.env): boolean {
  const depth = Number(env.PI_SUBAGENT_DEPTH);
  return env.PI_SUBAGENT_CHILD === "1" || (Number.isFinite(depth) && depth > 0);
}

export type HostExtension = (pi: ExtensionAPI, adapters: HostAdapters) => void;
