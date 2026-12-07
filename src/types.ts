export type Range = [number, number];
export interface Cue { a: number; b: number; o: string; z: string; w?: number }
export interface AudioChunk {
  sourceId: string; trackId: string; init: Uint8Array<ArrayBuffer> | null;
  mime: string; bytes: Uint8Array<ArrayBuffer>; t0: number; t1: number;
}
export interface TimedSegment { start: number; end: number; text: string }
export interface TimedWord { start: number; end: number; word: string }
export interface AsrResult { text?: string; language?: string; segments?: TimedSegment[]; words?: TimedWord[] }
export interface RequestOptions { signal?: AbortSignal; deadlineAt?: number; timeoutMs?: number; origin?: string }
export interface LegacySettings { server?: string; llmModel?: string }
export type Thinking = 'default' | 'disabled' | 'enabled';
export type TimestampMode = 'segment' | 'word';
export interface PrivateService { baseUrl: string; model: string; apiKey: string; concurrency: number; timestamps?: TimestampMode; thinking?: Thinking }
export type ProviderKind = 'asr' | 'mt';
export type AccessMode = 'sites' | 'all';
export interface PrivateProviders { revision: number; allowedOrigins: string[]; accessMode?: AccessMode; asr: PrivateService & { timestamps: TimestampMode }; mt: PrivateService }
export type PublicService = Omit<PrivateService, 'apiKey'> & { hasKey: boolean };
export interface PublicProviders { revision: number; allowedOrigins: string[]; accessMode?: AccessMode; activeAsrName?: string; activeMtName?: string; activeAsrId?: string; activeMtId?: string; asrConfigVersion?: string; mtConfigVersion?: string; asr: PublicService & { timestamps: TimestampMode }; mt: PublicService }
export interface PrivateProfile { id: string; name: string; service: PrivateService; updatedAt?: number }
export interface PublicProfile { id: string; name: string; service: PublicService; updatedAt?: number }
export interface ProfileCatalog {
  schemaVersion: 2; revision: number; accessMode: AccessMode; allowedOrigins: string[];
  activeAsrId: string; activeMtId: string; asrProfiles: PrivateProfile[]; mtProfiles: PrivateProfile[];
}
export interface PublicProfileCatalog extends Omit<ProfileCatalog, 'asrProfiles' | 'mtProfiles'> {
  asrProfiles: PublicProfile[]; mtProfiles: PublicProfile[];
}
export interface ProfileDraft {
  id?: string; name: string; baseUrl: string; model: string; concurrency: number;
  timestamps?: TimestampMode; thinking?: Thinking; enteredKey?: string; clearKey?: boolean;
}
export interface ApplyProfiles {
  activeAsrId: string; activeMtId: string; accessMode: AccessMode;
  origin?: string; allowOrigin?: boolean; expectedRevision: number;
}
export interface AppConfig {
  server: string; asrModel: string; llmModel: string; mtEngine: string; deeplxUrl: string;
  lang: string; target: string; translate: boolean; offset: number; mode: string;
  bucketSec: number; overlapSec: number; asrLeadHighSec: number; asrLeadLowSec: number;
  asrConcurrency: number; mtConcurrency: number; maxBuckets: number;
  maxLineChars: number; maxLineSec: number; fontSize: number;
  subtitleBottomVh: number; subtitleBackgroundOpacity: number;
  asrBaseUrl?: string; mtBaseUrl?: string;
}
export interface TimingSnapshot {
  started: number; success: number; failed: number; cancelled: number;
  totalMs: number; successMs: number;
  lastSuccessMs: number | null; lastAttemptMs: number | null;
}
export interface SessionTiming { asr: TimingSnapshot; mt: TimingSnapshot }
export interface WindowJob { t0: number; t1: number }
export interface InflightJob extends WindowJob { workerId: number; elapsedMs: number; cancelled?: boolean }
export interface TranslationJob extends InflightJob { count: number }
export interface AttemptResult { kind: 'success' | 'failed' | 'cancelled'; count: number; ms: number; at: number; message?: string }
export interface TranslationError extends WindowJob { message: string; at: number; ms: number }
export interface PoolStatus { active: number; concurrency: number; inflights: TranslationJob[]; inflight: TranslationJob | null; pending: number; last: AttemptResult | null; error: TranslationError | null; cooldownMs: number }
export interface TranslationStatus extends PoolStatus { enabled: boolean; configError: string }
export interface AsrPayload { providerRevision: number; lang?: string; mime?: string; buf: ArrayBuffer }
export interface MtPayload { providerRevision: number; target: string; texts: string[] }
export interface ProvidersPayload { action: 'get' | 'open'; legacy?: LegacySettings }
export interface Opened { opened: true }
export interface RpcSpec {
  ping: { payload: Record<string, never>; result: string };
  providers: { payload: ProvidersPayload; result: PublicProviders | Opened };
  asr: { payload: AsrPayload; result: AsrResult };
  mt: { payload: MtPayload; result: string[] };
}
export type RpcOp = keyof RpcSpec;
export type NetworkHandlers = { [K in RpcOp]: (payload: RpcSpec[K]['payload'], options: RequestOptions) => Promise<RpcSpec[K]['result']> | RpcSpec[K]['result'] };
export interface BridgeStatus { ready: boolean; version: string | null; error: string; mode: 'direct' | 'bridge' }
export function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(typeof value === 'string' ? value : '未知错误');
}
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
