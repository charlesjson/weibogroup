<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import type { UserProfile } from '../types';
import { formatTime, fallbackAvatar } from '../utils/format';
import { proxiedAvatarUrl } from '../utils/assets';

const props = defineProps<{ profile: UserProfile; accountId: string }>();
const emit = defineEmits<{ (e: 'close'): void }>();
const { t, locale }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });

const boxRef = ref<HTMLElement | null>(null);
let previouslyFocused: HTMLElement | null = null;

function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape') {
    e.stopPropagation();
    emit('close');
  }
}

onMounted(() => {
  previouslyFocused = document.activeElement as HTMLElement | null;
  document.addEventListener('keydown', onKeydown);
  boxRef.value?.focus();
});

onUnmounted(() => {
  document.removeEventListener('keydown', onKeydown);
  previouslyFocused?.focus?.();
});

const avatar = computed<string>(
  () =>
    proxiedAvatarUrl(props.accountId, props.profile.avatarHdUrl ?? props.profile.avatarUrl) ||
    fallbackAvatar(props.profile.screenName),
);

const genderLabel = computed<string>(() => {
  const g: string | null = props.profile.gender;
  if (g === 'm') return t('admin.ui.male');
  if (g === 'f') return t('admin.ui.female');
  return g || '-';
});

const verifiedLabel = computed<string | null>(() => {
  if (!props.profile.verified) return null;
  const type: number | null = props.profile.verifiedType;
  if (type === 0) return t('admin.ui.individualVerification');
  if (type === 2 || type === 3) return t('admin.ui.organizationVerification');
  if (type === 220) return t('admin.ui.governmentVerification');
  return t('admin.ui.verifiedBadge');
});

function parseJson(raw: string | undefined): unknown[] {
  if (!raw) return [];
  try {
    return JSON.parse(raw) as unknown[];
  } catch {
    return [];
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const education = computed<Record<string, unknown>[]>(() =>
  parseJson(props.profile.education).filter(isRecord),
);
const workExperience = computed<Record<string, unknown>[]>(() =>
  parseJson(props.profile.workExperience).filter(isRecord),
);

const numberFormatters = new Map<string, Intl.NumberFormat>();

function getNumberFormatter(loc: string, compact: boolean): Intl.NumberFormat {
  const key = `${loc}:${compact ? 'compact' : 'standard'}`;
  let formatter = numberFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.NumberFormat(loc, {
      notation: compact ? 'compact' : 'standard',
      maximumFractionDigits: 1,
    });
    numberFormatters.set(key, formatter);
  }
  return formatter;
}

function fmt(n: number | undefined): string {
  if (n == null) return '-';
  return getNumberFormatter(locale.value, n >= 10000).format(n);
}
</script>

<template>
  <div class="modal-backdrop" @click.self="emit('close')">
    <div
      ref="boxRef"
      class="modal-box"
      role="dialog"
      aria-modal="true"
      :aria-label="$t('admin.ui.profileAria', { name: profile.screenName ?? profile.uid })"
      tabindex="-1"
    >
      <button class="modal-close" @click="emit('close')" :aria-label="$t('common.close')">×</button>

      <div class="profile-header">
        <img class="profile-avatar" :src="avatar" :alt="profile.screenName ?? profile.uid" />
        <div class="profile-headline">
          <div class="profile-name">{{ profile.screenName ?? profile.uid }}</div>
          <div class="profile-uid">UID: {{ profile.uid }}</div>
          <div v-if="verifiedLabel" class="profile-verified">
            <span class="badge verified">V</span> {{ verifiedLabel }}
            <span v-if="profile.verifiedReason" class="verified-reason">· {{ profile.verifiedReason }}</span>
          </div>
          <div v-if="profile.description" class="profile-bio">{{ profile.description }}</div>
        </div>
      </div>

      <div class="profile-stats">
        <div class="stat-item">
          <span class="stat-value">{{ fmt(profile.statusesCount) }}</span>
          <span class="stat-label">{{ $t('admin.ui.posts') }}</span>
        </div>
        <div class="stat-item">
          <span class="stat-value">{{ fmt(profile.friendsCount) }}</span>
          <span class="stat-label">{{ $t('admin.ui.following') }}</span>
        </div>
        <div class="stat-item">
          <span class="stat-value">{{ fmt(profile.followersCount) }}</span>
          <span class="stat-label">{{ $t('admin.ui.followersLabel') }}</span>
        </div>
      </div>

      <div class="profile-fields">
        <div class="field-row">
          <span class="field-label">{{ $t('admin.ui.gender') }}</span>
          <span class="field-value">{{ genderLabel }}</span>
        </div>
        <div v-if="profile.birthday" class="field-row">
          <span class="field-label">{{ $t('admin.ui.birthday') }}</span>
          <span class="field-value">{{ profile.birthday }}</span>
        </div>
        <div v-if="profile.location" class="field-row">
          <span class="field-label">{{ $t('admin.ui.location') }}</span>
          <span class="field-value">{{ profile.location }}</span>
        </div>
        <div v-if="profile.registeredAt" class="field-row">
          <span class="field-label">{{ $t('admin.ui.registeredAt') }}</span>
          <span class="field-value">{{ profile.registeredAt }}</span>
        </div>
        <div v-if="profile.weiboLevel != null" class="field-row">
          <span class="field-label">{{ $t('admin.ui.weiboLevel') }}</span>
          <span class="field-value">Lv.{{ profile.weiboLevel }}</span>
        </div>
        <div v-if="profile.memberLevel != null" class="field-row">
          <span class="field-label">{{ $t('admin.ui.memberLevel') }}</span>
          <span class="field-value">{{
            profile.memberLevel === 0
              ? $t('admin.ui.noMembership')
              : $t('admin.ui.memberLevelValue', { level: profile.memberLevel })
          }}</span>
        </div>
        <div v-if="profile.sunshineCredit != null" class="field-row">
          <span class="field-label">{{ $t('admin.ui.credit') }}</span>
          <span class="field-value">{{ profile.sunshineCredit }}</span>
        </div>
        <div v-if="profile.profileUrl" class="field-row">
          <span class="field-label">{{ $t('admin.ui.homepage') }}</span>
          <a
            class="field-value field-link"
            :href="`https://weibo.com${profile.profileUrl}`"
            target="_blank"
            rel="noopener"
          >
            weibo.com{{ profile.profileUrl }}
          </a>
        </div>
        <div v-if="profile.scrapedAt" class="field-row">
          <span class="field-label">{{ $t('admin.ui.collectedAt') }}</span>
          <span class="field-value">{{ formatTime(profile.scrapedAt) }}</span>
        </div>
      </div>

      <div v-if="education.length" class="career-section">
        <div class="career-title">{{ $t('admin.ui.education') }}</div>
        <div v-for="(school, i) in education" :key="i" class="career-item">
          {{ school.school_name ?? school.name ?? JSON.stringify(school) }}
        </div>
      </div>

      <div v-if="workExperience.length" class="career-section">
        <div class="career-title">{{ $t('admin.ui.work') }}</div>
        <div v-for="(job, i) in workExperience" :key="i" class="career-item">
          {{ job.company_name ?? job.name ?? JSON.stringify(job) }}
          <span v-if="job.department" class="career-sub"> · {{ job.department }}</span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.modal-backdrop {
  position: fixed;
  inset: 0;
  background: rgb(0 0 0 / 40%);
  display: grid;
  place-items: center;
  z-index: 100;
  padding: 20px;
}

.modal-box {
  background: var(--color-panel);
  border-radius: 18px;
  box-shadow: 0 24px 80px rgb(0 0 0 / 30%);
  width: 100%;
  max-width: 520px;
  max-height: 85vh;
  overflow-y: auto;
  padding: 28px;
  position: relative;
  display: grid;
  gap: 18px;
}

.modal-close {
  position: absolute;
  top: 14px;
  right: 16px;
  border: none;
  background: var(--color-wash);
  color: var(--color-muted);
  width: 28px;
  height: 28px;
  border-radius: 50%;
  font-size: 18px;
  line-height: 1;
  display: grid;
  place-items: center;
  padding: 0;
}

.modal-close:hover {
  background: var(--color-line);
  color: var(--color-ink);
}

.profile-header {
  display: flex;
  gap: 16px;
  align-items: flex-start;
}

.profile-avatar {
  width: 72px;
  height: 72px;
  border-radius: 50%;
  object-fit: cover;
  flex-shrink: 0;
  background: var(--color-wash);
}

.profile-headline {
  display: grid;
  gap: 4px;
  min-width: 0;
}

.profile-name {
  font-weight: 700;
  font-size: 17px;
}
.profile-uid {
  color: var(--color-muted);
  font-size: 12px;
  font-family: monospace;
}

.profile-verified {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: var(--color-accent);
}

.badge.verified {
  background: var(--color-accent);
  color: var(--color-accent-ink);
  font-size: 10px;
  font-weight: 700;
  border-radius: 999px;
  padding: 1px 5px;
}

.verified-reason {
  color: var(--color-muted);
}

.profile-bio {
  font-size: 12px;
  color: var(--color-muted);
  margin-top: 4px;
  line-height: 1.5;
}

.profile-stats {
  display: flex;
  gap: 0;
  border: 1px solid var(--color-line);
  border-radius: 10px;
  overflow: hidden;
}

.stat-item {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 12px 8px;
  border-right: 1px solid var(--color-line);
}

.stat-item:last-child {
  border-right: none;
}

.stat-value {
  font-weight: 700;
  font-size: 16px;
}
.stat-label {
  font-size: 11px;
  color: var(--color-muted);
  margin-top: 2px;
}

.profile-fields {
  display: grid;
  gap: 0;
  border: 1px solid var(--color-line);
  border-radius: 10px;
  overflow: hidden;
}

.field-row {
  display: flex;
  gap: 12px;
  padding: 9px 14px;
  border-bottom: 1px solid var(--color-line);
  font-size: 13px;
}

.field-row:last-child {
  border-bottom: none;
}

.field-label {
  color: var(--color-muted);
  width: 70px;
  flex-shrink: 0;
}

.field-value {
  color: var(--color-ink);
}
.field-link {
  color: var(--color-accent);
  text-decoration: none;
}
.field-link:hover {
  text-decoration: underline;
}

.career-section {
  display: grid;
  gap: 6px;
}
.career-title {
  font-weight: 600;
  font-size: 13px;
  color: var(--color-muted);
}

.career-item {
  padding: 8px 12px;
  background: var(--color-wash);
  border-radius: 7px;
  font-size: 13px;
}

.career-sub {
  color: var(--color-muted);
}
</style>
