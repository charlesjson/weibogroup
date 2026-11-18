export const INGEST_SOURCES = [
  'realtime',
  'latest-poll',
  'startup',
  'catchup',
  'backfill',
  'manual-history',
  'viewer-sync',
  'viewer-older',
] as const;

export type IngestSource = (typeof INGEST_SOURCES)[number];

export const DEFAULT_RULE_INGEST_SOURCES: IngestSource[] = ['realtime', 'latest-poll'];

const INGEST_SOURCE_SET = new Set<string>(INGEST_SOURCES);

export function normalizeIngestSources(
  value: unknown,
  fallback = DEFAULT_RULE_INGEST_SOURCES,
): IngestSource[] {
  if (!Array.isArray(value)) return [...fallback];
  return [
    ...new Set(value.map(String).filter((source): source is IngestSource => INGEST_SOURCE_SET.has(source))),
  ];
}
