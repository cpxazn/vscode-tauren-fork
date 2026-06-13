import type {
  PiRuntimeSettingsMeta,
  TaurenChatContextUsage,
  TaurenChatModelMeta,
  TaurenChatSessionMetaSnapshot,
  SessionMetadataCacheStorage
} from './types';
import { isRecord } from '../shared/typeGuards';

const cachedSessionMetaStorageKey = 'tauren.cachedSessionMeta';
const legacyCachedModelMetaStorageKey = 'tauren.cachedModelMeta';

export function readCachedSessionMeta(storage: SessionMetadataCacheStorage | undefined): TaurenChatSessionMetaSnapshot | undefined {
  const value = storage?.get<unknown>(cachedSessionMetaStorageKey);
  const snapshot = parseCachedSessionMeta(value);

  if (snapshot) {
    return snapshot;
  }

  const legacyModelMeta = parseCachedModelMeta(storage?.get<unknown>(legacyCachedModelMetaStorageKey));

  return legacyModelMeta ? { model: legacyModelMeta } : undefined;
}

export function writeCachedSessionMeta(
  storage: SessionMetadataCacheStorage | undefined,
  metadata: TaurenChatSessionMetaSnapshot
): void {
  if (!storage) {
    return;
  }

  const value = hasCachedSessionMeta(metadata) ? metadata : undefined;
  void storage.update(cachedSessionMetaStorageKey, value)?.then(undefined, () => undefined);
  void storage.update(legacyCachedModelMetaStorageKey, undefined)?.then(undefined, () => undefined);
}

function parseCachedSessionMeta(value: unknown): TaurenChatSessionMetaSnapshot | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const model = parseCachedModelMeta(value.model);
  const modelOptions = parseCachedModelOptions(value.modelOptions);
  const contextUsage = parseCachedContextUsage(value.contextUsage);
  const piSettings = parseCachedPiSettings(value.piSettings);
  const snapshot: TaurenChatSessionMetaSnapshot = {};

  if (model) {
    snapshot.model = model;
  }

  if (modelOptions) {
    snapshot.modelOptions = modelOptions;
  }

  if (contextUsage) {
    snapshot.contextUsage = contextUsage;
  }

  if (piSettings) {
    snapshot.piSettings = piSettings;
  }

  return hasCachedSessionMeta(snapshot) ? snapshot : undefined;
}

function parseCachedModelMeta(value: unknown): TaurenChatModelMeta | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const id = getRecordString(value, 'id');

  if (!id) {
    return undefined;
  }

  return {
    label: getRecordString(value, 'label') || id,
    provider: getRecordString(value, 'provider') ?? '',
    id,
    reasoning: value.reasoning === true,
    thinkingLevel: getRecordString(value, 'thinkingLevel') ?? ''
  };
}

function parseCachedPiSettings(value: unknown): PiRuntimeSettingsMeta | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const keys = Object.keys(value);
  if (keys.length === 0) {
    return undefined;
  }

  return { ...value } as PiRuntimeSettingsMeta;
}

function parseCachedModelOptions(value: unknown): TaurenChatSessionMetaSnapshot['modelOptions'] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }

  const modelOptions = value.flatMap((item) => {
    if (!isRecord(item)) {
      return [];
    }

    const provider = getRecordString(item, 'provider');
    const id = getRecordString(item, 'id');

    if (!provider || !id) {
      return [];
    }

    return [{
      provider,
      id,
      name: getRecordString(item, 'name') || id,
      reasoning: item.reasoning === true
    }];
  });

  return modelOptions.length > 0 ? modelOptions : undefined;
}

function parseCachedContextUsage(value: unknown): TaurenChatContextUsage | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const label = getRecordString(value, 'label');

  if (!label) {
    return undefined;
  }

  return {
    label,
    title: getRecordString(value, 'title') ?? '',
    level: getRecordString(value, 'level') ?? '',
    ...(getRecordNumber(value, 'tokens') !== undefined ? { tokens: getRecordNumber(value, 'tokens') } : {}),
    ...(getRecordNumber(value, 'contextWindow') !== undefined ? { contextWindow: getRecordNumber(value, 'contextWindow') } : {})
  };
}

function hasCachedSessionMeta(snapshot: TaurenChatSessionMetaSnapshot): boolean {
  return Boolean(
    snapshot.model
    || (snapshot.modelOptions && snapshot.modelOptions.length > 0)
    || snapshot.contextUsage
    || (snapshot.piSettings && Object.keys(snapshot.piSettings).length > 0)
  );
}

function getRecordString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

function getRecordNumber(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
