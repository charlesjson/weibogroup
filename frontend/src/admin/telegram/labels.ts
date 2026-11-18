import type { ComposerTranslation } from 'vue-i18n';
import { formatNumber } from '../../utils/format';
import type { OverviewTotals, StatsRow } from './model';

function translatedLabel(
  t: ComposerTranslation,
  value: string,
  keys: Record<string, string>,
  fallback?: string,
): string {
  return keys[value] ? t(keys[value]) : (fallback ?? t('common.unknown'));
}

export interface NotificationLabels {
  accessLevel: (value: string) => string;
  activityAction: (value: string) => string;
  activityKind: (value: string) => string;
  chatType: (value: string) => string;
  entitySource: (value: string) => string;
  ingestSource: (value: string) => string;
  matchType: (value: string) => string;
  platform: (value: string) => string;
  pushStatus: (value: string) => string;
}

/** Localized labels shared by the independently rendered notification sections. */
export function createNotificationLabels(t: ComposerTranslation): NotificationLabels {
  return {
    accessLevel: (value: string): string =>
      translatedLabel(
        t,
        value,
        {
          viewer: 'admin.ui.telegram.phase1.levelViewer',
          admin: 'admin.ui.telegram.phase1.levelAdmin',
          owner: 'admin.ui.telegram.phase1.levelOwner',
        },
        value,
      ),
    activityAction: (value: string): string =>
      translatedLabel(t, value, {
        'channel.create': 'admin.ui.telegram.phase1.activityChannelCreate',
        'channel.update': 'admin.ui.telegram.phase1.activityChannelUpdate',
        'channel.delete': 'admin.ui.telegram.phase1.activityChannelDelete',
        'target.upsert': 'admin.ui.telegram.phase1.activityTargetUpsert',
        'target.delete': 'admin.ui.telegram.phase1.activityTargetDelete',
        'auth.code.create': 'admin.ui.telegram.phase1.activityAuthCodeCreate',
        bind: 'admin.ui.telegram.phase1.activityBind',
        addrule: 'admin.ui.telegram.phase1.activityAddRule',
      }),
    activityKind: (value: string): string =>
      translatedLabel(t, value, {
        command: 'admin.ui.telegram.phase1.activityKindCommand',
        config: 'admin.ui.telegram.phase1.activityKindConfig',
        auth: 'admin.ui.telegram.phase1.activityKindAuth',
      }),
    chatType: (value: string): string =>
      translatedLabel(t, value, {
        user: 'admin.ui.telegram.phase1.grantKindPrivate',
        private: 'admin.ui.telegram.phase1.grantKindPrivate',
        group: 'admin.ui.telegram.phase1.grantKindGroup',
        channel: 'admin.ui.telegram.phase1.grantKindChannel',
      }),
    entitySource: (value: string): string =>
      translatedLabel(t, value, {
        manual: 'admin.ui.telegram.phase1.sourceManual',
        bot: 'admin.ui.telegram.phase1.sourceBot',
        import: 'admin.ui.telegram.phase1.sourceImport',
        system: 'admin.ui.telegram.phase1.sourceSystem',
      }),
    ingestSource: (value: string): string =>
      translatedLabel(
        t,
        value,
        {
          realtime: 'admin.ui.telegram.phase1.ingestRealtime',
          'latest-poll': 'admin.ui.telegram.phase1.ingestLatestPoll',
          startup: 'admin.ui.telegram.phase1.ingestStartup',
          catchup: 'admin.ui.telegram.phase1.ingestCatchup',
          backfill: 'admin.ui.telegram.phase1.ingestBackfill',
          'manual-history': 'admin.ui.telegram.phase1.ingestManualHistory',
          'viewer-sync': 'admin.ui.telegram.phase1.ingestViewerSync',
          'viewer-older': 'admin.ui.telegram.phase1.ingestViewerOlder',
        },
        value,
      ),
    matchType: (value: string): string =>
      translatedLabel(
        t,
        value,
        {
          contains: 'admin.ui.telegram.phase1.matchContains',
          exact: 'admin.ui.telegram.phase1.matchExact',
          regex: 'admin.ui.telegram.phase1.matchRegex',
        },
        value,
      ),
    platform: (value: string): string =>
      translatedLabel(t, value, {
        telegram: 'admin.ui.telegram.phase1.platformTelegram',
        discord: 'admin.ui.telegram.phase1.platformDiscord',
      }),
    pushStatus: (value: string): string =>
      translatedLabel(t, value, {
        sent: 'admin.ui.telegram.phase1.pushStatusSent',
        failed: 'admin.ui.telegram.phase1.pushStatusFailed',
        dead: 'admin.ui.telegram.phase1.pushStatusDead',
        queued: 'admin.ui.telegram.phase1.pushStatusQueued',
        sending: 'admin.ui.telegram.phase1.pushStatusSending',
        delivering: 'admin.ui.telegram.phase1.pushStatusSending',
        cancelled: 'admin.ui.telegram.phase1.pushStatusCancelled',
      }),
  };
}

export function formatStatsRatio(row: OverviewTotals): string {
  return `${formatNumber(row.hitCount)}/${formatNumber(row.pushCount)}`;
}

export function statsLabel(row: StatsRow, fallback: string): string {
  return row.displayName || row.ruleName || row.keyword || row.chatId || fallback;
}
