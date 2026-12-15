<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import {
  BUBBLE_FONT_SIZE_MAX,
  BUBBLE_FONT_SIZE_MIN,
  BUBBLE_MAX_WIDTH_MAX,
  BUBBLE_MAX_WIDTH_MIN,
  BUBBLE_RADIUS_MAX,
  BUBBLE_RADIUS_MIN,
  useBubbleStyle,
  type BubbleAlignment,
  type BubbleBorderStyle,
  type BubbleDensity,
  type BubbleShadowStyle,
  type BubbleTailStyle,
} from '../composables/useBubbleStyle';

const {
  config,
  resolvedTheme,
  isCustomized,
  presets,
  swatches,
  applyPreset,
  setTail,
  setRadius,
  setBorderStyle,
  setShadow,
  setAlignment,
  setDensity,
  setFontSize,
  setMaxWidth,
  setUseCustomColors,
  setCustomColor,
  resetBubbleStyle,
} = useBubbleStyle();

const open = ref<boolean>(false);
const wrapRef = ref<HTMLElement | null>(null);

const activeColors = computed(() => config.value.customColors[resolvedTheme.value]);
const activeSwatches = computed(() => swatches[resolvedTheme.value]);

const tailOptions: ReadonlyArray<{ value: BubbleTailStyle; labelKey: string }> = [
  { value: 'corner', labelKey: 'bubbleStyle.tailCorner' },
  { value: 'round', labelKey: 'bubbleStyle.tailRound' },
  { value: 'sharp', labelKey: 'bubbleStyle.tailSharp' },
];

const borderOptions: ReadonlyArray<{ value: BubbleBorderStyle; labelKey: string }> = [
  { value: 'subtle', labelKey: 'bubbleStyle.borderSubtle' },
  { value: 'none', labelKey: 'bubbleStyle.borderNone' },
  { value: 'strong', labelKey: 'bubbleStyle.borderStrong' },
];

const shadowOptions: ReadonlyArray<{ value: BubbleShadowStyle; labelKey: string }> = [
  { value: 'none', labelKey: 'bubbleStyle.shadowNone' },
  { value: 'soft', labelKey: 'bubbleStyle.shadowSoft' },
  { value: 'elevated', labelKey: 'bubbleStyle.shadowElevated' },
];

const alignOptions: ReadonlyArray<{ value: BubbleAlignment; labelKey: string }> = [
  { value: 'split', labelKey: 'bubbleStyle.alignSplit' },
  { value: 'left', labelKey: 'bubbleStyle.alignLeft' },
];

const densityOptions: ReadonlyArray<{ value: BubbleDensity; labelKey: string }> = [
  { value: 'compact', labelKey: 'bubbleStyle.densityCompact' },
  { value: 'comfortable', labelKey: 'bubbleStyle.densityComfortable' },
  { value: 'spacious', labelKey: 'bubbleStyle.densitySpacious' },
];

function toggleOpen(): void {
  open.value = !open.value;
}

function close(): void {
  open.value = false;
}

function onOutsidePointerDown(event: PointerEvent): void {
  const target = event.target as Node | null;
  if (!target || wrapRef.value?.contains(target)) return;
  open.value = false;
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.stopPropagation();
    open.value = false;
  }
}

watch(open, (isOpen) => {
  if (isOpen) {
    window.addEventListener('pointerdown', onOutsidePointerDown, true);
    window.addEventListener('keydown', onKeydown);
  } else {
    window.removeEventListener('pointerdown', onOutsidePointerDown, true);
    window.removeEventListener('keydown', onKeydown);
  }
});

onBeforeUnmount(() => {
  window.removeEventListener('pointerdown', onOutsidePointerDown, true);
  window.removeEventListener('keydown', onKeydown);
});

function onColorInput(side: 'inBg' | 'outBg', event: Event): void {
  const input = event.target as HTMLInputElement | null;
  if (!input) return;
  setCustomColor(side, input.value);
}

function onRadiusInput(event: Event): void {
  const input = event.target as HTMLInputElement | null;
  if (!input) return;
  setRadius(Number(input.value));
}

function onFontSizeInput(event: Event): void {
  const input = event.target as HTMLInputElement | null;
  if (!input) return;
  setFontSize(Number(input.value));
}

function onMaxWidthInput(event: Event): void {
  const input = event.target as HTMLInputElement | null;
  if (!input) return;
  setMaxWidth(Number(input.value));
}
</script>

<template>
  <div ref="wrapRef" class="bubble-style-wrap">
    <button
      type="button"
      class="bubble-style-trigger"
      :class="{ active: open, customized: isCustomized }"
      data-testid="bubble-style-trigger"
      :title="$t('bubbleStyle.buttonTitle')"
      :aria-label="$t('bubbleStyle.buttonTitle')"
      :aria-expanded="open"
      aria-haspopup="dialog"
      @click="toggleOpen"
    >
      <svg
        width="15"
        height="15"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.9"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M21 12a8.5 8.5 0 0 1-12.55 7.47L3 21l1.53-5.45A8.5 8.5 0 1 1 21 12Z" />
        <circle cx="9.2" cy="11.5" r="1.1" fill="currentColor" stroke="none" />
        <circle cx="12.5" cy="9.4" r="1.1" fill="currentColor" stroke="none" />
        <circle cx="15.3" cy="12" r="1.1" fill="currentColor" stroke="none" />
      </svg>
      <span v-if="isCustomized" class="customized-dot" aria-hidden="true" />
    </button>

    <div
      v-if="open"
      class="bubble-style-popover"
      data-testid="bubble-style-popover"
      role="dialog"
      :aria-label="$t('bubbleStyle.panelTitle')"
      @keydown.esc.stop="close"
    >
      <div class="bs-header">
        <div class="bs-header-title">
          <span class="bs-title">{{ $t('bubbleStyle.panelTitle') }}</span>
          <span class="bs-theme-pill" data-testid="bubble-style-theme-pill">
            {{ $t(resolvedTheme === 'dark' ? 'bubbleStyle.modeDark' : 'bubbleStyle.modeLight') }}
          </span>
        </div>
        <button
          type="button"
          class="bs-reset-btn"
          data-testid="bubble-style-reset"
          :disabled="!isCustomized"
          @click="resetBubbleStyle"
        >
          {{ $t('bubbleStyle.reset') }}
        </button>
      </div>

      <div class="bs-body">
        <!-- Live Mini Preview -->
        <section class="bs-preview-card" data-testid="bubble-style-preview">
          <div class="bs-preview-row in">
            <span class="bs-preview-avatar in" aria-hidden="true">{{ $t('bubbleStyle.previewIncomingSender').slice(0, 1) }}</span>
            <div class="bs-preview-col">
              <span class="bs-preview-sender">{{ $t('bubbleStyle.previewIncomingSender') }}</span>
              <div class="bs-preview-bubble in">
                {{ $t('bubbleStyle.previewIncomingText') }}
              </div>
            </div>
          </div>
          <div class="bs-preview-row out" :class="{ 'align-left': config.alignment === 'left' }">
            <span class="bs-preview-avatar out" aria-hidden="true">{{ $t('bubbleStyle.previewOutgoingSender').slice(0, 1) }}</span>
            <div class="bs-preview-col">
              <span class="bs-preview-sender self">{{ $t('bubbleStyle.previewOutgoingSender') }}</span>
              <div class="bs-preview-bubble out">
                {{ $t('bubbleStyle.previewOutgoingText') }}
              </div>
            </div>
          </div>
        </section>

        <!-- Presets -->
        <section class="bs-section">
          <div class="bs-section-head">
            <span class="bs-section-label">{{ $t('bubbleStyle.sectionPresets') }}</span>
          </div>
          <div class="bs-preset-grid" role="radiogroup" :aria-label="$t('bubbleStyle.sectionPresets')">
            <button
              v-for="preset in presets"
              :key="preset.id"
              type="button"
              role="radio"
              class="bs-preset-card"
              :class="{ active: !config.useCustomColors && config.preset === preset.id }"
              :aria-checked="!config.useCustomColors && config.preset === preset.id"
              :data-testid="`bubble-preset-${preset.id}`"
              @click="applyPreset(preset.id)"
            >
              <span class="bs-preset-swatches" aria-hidden="true">
                <span
                  class="bs-preset-pill in"
                  :style="{
                    background: preset[resolvedTheme].swatchIn,
                    borderColor: preset[resolvedTheme].inBorderSubtle,
                  }"
                />
                <span
                  class="bs-preset-pill out"
                  :style="{
                    background: preset[resolvedTheme].swatchOut,
                    borderColor: preset[resolvedTheme].outBorderSubtle,
                  }"
                />
              </span>
              <span class="bs-preset-name">{{ $t(`bubbleStyle.presets.${preset.id}`) }}</span>
            </button>
          </div>
        </section>

        <!-- Custom Colors -->
        <section class="bs-section">
          <div class="bs-section-head">
            <span class="bs-section-label">{{ $t('bubbleStyle.sectionColors') }}</span>
            <button
              type="button"
              role="switch"
              class="bs-switch"
              :class="{ checked: config.useCustomColors }"
              :aria-checked="config.useCustomColors"
              :aria-label="$t('bubbleStyle.customColorsToggle')"
              data-testid="bubble-custom-colors-toggle"
              @click="setUseCustomColors(!config.useCustomColors)"
            >
              <span class="bs-switch-thumb" />
            </button>
          </div>

          <div class="bs-color-rows" :class="{ muted: !config.useCustomColors }">
            <div class="bs-color-row">
              <div class="bs-color-meta">
                <label class="bs-color-label" for="bs-color-in">{{ $t('bubbleStyle.incomingColor') }}</label>
                <span class="bs-color-hex">{{ activeColors.inBg.toUpperCase() }}</span>
              </div>
              <div class="bs-color-controls">
                <label class="bs-color-picker-well" :style="{ background: activeColors.inBg }">
                  <input
                    id="bs-color-in"
                    type="color"
                    class="bs-color-input"
                    data-testid="bubble-custom-in-color"
                    :value="activeColors.inBg"
                    :aria-label="$t('bubbleStyle.incomingColor')"
                    @input="onColorInput('inBg', $event)"
                  />
                </label>
                <div class="bs-swatches">
                  <button
                    v-for="(hex, idx) in activeSwatches.incoming"
                    :key="`in-${hex}`"
                    type="button"
                    class="bs-swatch"
                    :class="{ active: config.useCustomColors && activeColors.inBg.toLowerCase() === hex }"
                    :style="{ background: hex }"
                    :title="hex.toUpperCase()"
                    :aria-label="`${$t('bubbleStyle.incomingColor')} ${hex.toUpperCase()}`"
                    :data-testid="`bubble-swatch-in-${idx}`"
                    @click="setCustomColor('inBg', hex)"
                  />
                </div>
              </div>
            </div>

            <div class="bs-color-row">
              <div class="bs-color-meta">
                <label class="bs-color-label" for="bs-color-out">{{ $t('bubbleStyle.outgoingColor') }}</label>
                <span class="bs-color-hex">{{ activeColors.outBg.toUpperCase() }}</span>
              </div>
              <div class="bs-color-controls">
                <label class="bs-color-picker-well" :style="{ background: activeColors.outBg }">
                  <input
                    id="bs-color-out"
                    type="color"
                    class="bs-color-input"
                    data-testid="bubble-custom-out-color"
                    :value="activeColors.outBg"
                    :aria-label="$t('bubbleStyle.outgoingColor')"
                    @input="onColorInput('outBg', $event)"
                  />
                </label>
                <div class="bs-swatches">
                  <button
                    v-for="(hex, idx) in activeSwatches.outgoing"
                    :key="`out-${hex}`"
                    type="button"
                    class="bs-swatch"
                    :class="{ active: config.useCustomColors && activeColors.outBg.toLowerCase() === hex }"
                    :style="{ background: hex }"
                    :title="hex.toUpperCase()"
                    :aria-label="`${$t('bubbleStyle.outgoingColor')} ${hex.toUpperCase()}`"
                    :data-testid="`bubble-swatch-out-${idx}`"
                    @click="setCustomColor('outBg', hex)"
                  />
                </div>
              </div>
            </div>

            <p class="bs-hint">{{ $t('bubbleStyle.colorsThemeHint') }}</p>
          </div>
        </section>

        <!-- Shape & Surface -->
        <section class="bs-section">
          <div class="bs-section-head">
            <span class="bs-section-label">{{ $t('bubbleStyle.sectionShape') }}</span>
          </div>

          <div class="bs-control-group">
            <div class="bs-control-row">
              <span class="bs-control-label">{{ $t('bubbleStyle.tailLabel') }}</span>
              <div class="bs-segmented" role="radiogroup" :aria-label="$t('bubbleStyle.tailLabel')">
                <button
                  v-for="opt in tailOptions"
                  :key="opt.value"
                  type="button"
                  role="radio"
                  class="bs-seg-btn"
                  :class="{ active: config.tail === opt.value }"
                  :aria-checked="config.tail === opt.value"
                  :data-testid="`bubble-tail-${opt.value}`"
                  @click="setTail(opt.value)"
                >
                  {{ $t(opt.labelKey) }}
                </button>
              </div>
            </div>

            <div class="bs-slider-row">
              <div class="bs-slider-head">
                <label class="bs-control-label" for="bs-radius-slider">{{ $t('bubbleStyle.radiusLabel') }}</label>
                <span class="bs-slider-val">{{ config.radius }}px</span>
              </div>
              <input
                id="bs-radius-slider"
                type="range"
                class="bs-slider"
                data-testid="bubble-radius-slider"
                :min="BUBBLE_RADIUS_MIN"
                :max="BUBBLE_RADIUS_MAX"
                step="1"
                :value="config.radius"
                @input="onRadiusInput"
              />
            </div>

            <div class="bs-control-row">
              <span class="bs-control-label">{{ $t('bubbleStyle.borderLabel') }}</span>
              <div class="bs-segmented" role="radiogroup" :aria-label="$t('bubbleStyle.borderLabel')">
                <button
                  v-for="opt in borderOptions"
                  :key="opt.value"
                  type="button"
                  role="radio"
                  class="bs-seg-btn"
                  :class="{ active: config.borderStyle === opt.value }"
                  :aria-checked="config.borderStyle === opt.value"
                  :data-testid="`bubble-border-${opt.value}`"
                  @click="setBorderStyle(opt.value)"
                >
                  {{ $t(opt.labelKey) }}
                </button>
              </div>
            </div>

            <div class="bs-control-row">
              <span class="bs-control-label">{{ $t('bubbleStyle.shadowLabel') }}</span>
              <div class="bs-segmented" role="radiogroup" :aria-label="$t('bubbleStyle.shadowLabel')">
                <button
                  v-for="opt in shadowOptions"
                  :key="opt.value"
                  type="button"
                  role="radio"
                  class="bs-seg-btn"
                  :class="{ active: config.shadow === opt.value }"
                  :aria-checked="config.shadow === opt.value"
                  :data-testid="`bubble-shadow-${opt.value}`"
                  @click="setShadow(opt.value)"
                >
                  {{ $t(opt.labelKey) }}
                </button>
              </div>
            </div>
          </div>
        </section>

        <!-- Layout & Reading -->
        <section class="bs-section">
          <div class="bs-section-head">
            <span class="bs-section-label">{{ $t('bubbleStyle.sectionTypography') }}</span>
          </div>

          <div class="bs-control-group">
            <div class="bs-control-row">
              <span class="bs-control-label">{{ $t('bubbleStyle.alignLabel') }}</span>
              <div class="bs-segmented" role="radiogroup" :aria-label="$t('bubbleStyle.alignLabel')">
                <button
                  v-for="opt in alignOptions"
                  :key="opt.value"
                  type="button"
                  role="radio"
                  class="bs-seg-btn"
                  :class="{ active: config.alignment === opt.value }"
                  :aria-checked="config.alignment === opt.value"
                  :data-testid="`bubble-align-${opt.value}`"
                  @click="setAlignment(opt.value)"
                >
                  {{ $t(opt.labelKey) }}
                </button>
              </div>
            </div>

            <div class="bs-control-row">
              <span class="bs-control-label">{{ $t('bubbleStyle.densityLabel') }}</span>
              <div class="bs-segmented" role="radiogroup" :aria-label="$t('bubbleStyle.densityLabel')">
                <button
                  v-for="opt in densityOptions"
                  :key="opt.value"
                  type="button"
                  role="radio"
                  class="bs-seg-btn"
                  :class="{ active: config.density === opt.value }"
                  :aria-checked="config.density === opt.value"
                  :data-testid="`bubble-density-${opt.value}`"
                  @click="setDensity(opt.value)"
                >
                  {{ $t(opt.labelKey) }}
                </button>
              </div>
            </div>

            <div class="bs-slider-row">
              <div class="bs-slider-head">
                <label class="bs-control-label" for="bs-font-size-slider">{{ $t('bubbleStyle.fontSizeLabel') }}</label>
                <span class="bs-slider-val">{{ config.fontSize }}px</span>
              </div>
              <input
                id="bs-font-size-slider"
                type="range"
                class="bs-slider"
                data-testid="bubble-font-size-slider"
                :min="BUBBLE_FONT_SIZE_MIN"
                :max="BUBBLE_FONT_SIZE_MAX"
                step="0.5"
                :value="config.fontSize"
                @input="onFontSizeInput"
              />
            </div>

            <div class="bs-slider-row">
              <div class="bs-slider-head">
                <label class="bs-control-label" for="bs-max-width-slider">{{ $t('bubbleStyle.maxWidthLabel') }}</label>
                <span class="bs-slider-val">{{ config.maxWidth }}%</span>
              </div>
              <input
                id="bs-max-width-slider"
                type="range"
                class="bs-slider"
                data-testid="bubble-max-width-slider"
                :min="BUBBLE_MAX_WIDTH_MIN"
                :max="BUBBLE_MAX_WIDTH_MAX"
                step="2"
                :value="config.maxWidth"
                @input="onMaxWidthInput"
              />
            </div>
          </div>
        </section>
      </div>
    </div>
  </div>
</template>

<style scoped>
.bubble-style-wrap {
  position: relative;
  display: inline-flex;
  flex-shrink: 0;
}

.bubble-style-trigger {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  background: var(--color-surface);
  color: var(--color-muted);
  transition:
    background-color 140ms ease,
    border-color 140ms ease,
    color 140ms ease;
}

.bubble-style-trigger:hover {
  background: var(--color-wash);
  color: var(--color-ink);
  border-color: color-mix(in srgb, var(--color-muted) 40%, transparent);
}

.bubble-style-trigger.active {
  background: var(--color-accent-soft);
  border-color: color-mix(in srgb, var(--color-accent) 45%, var(--color-line));
  color: var(--color-accent);
}

.customized-dot {
  position: absolute;
  top: 4px;
  right: 4px;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--color-accent);
  box-shadow: 0 0 0 1.5px var(--color-surface);
}

.bubble-style-popover {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 65;
  width: 340px;
  max-width: calc(100vw - 24px);
  max-height: min(78vh, 620px);
  display: flex;
  flex-direction: column;
  border: 1px solid var(--color-line);
  border-radius: 12px;
  background: var(--color-panel);
  box-shadow: var(--shadow-float);
  overflow: hidden;
}

.bs-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 11px 14px;
  border-bottom: 1px solid var(--color-line);
  background: var(--color-panel);
  flex-shrink: 0;
}

.bs-header-title {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.bs-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--color-ink);
  letter-spacing: -0.01em;
}

.bs-theme-pill {
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--color-surface-subtle);
  color: var(--color-muted);
  font-size: 10.5px;
  font-weight: 500;
  white-space: nowrap;
}

.bs-reset-btn {
  padding: 3px 9px;
  border: 1px solid var(--color-line);
  border-radius: 6px;
  background: var(--color-surface);
  color: var(--color-ink);
  font-size: 11px;
  font-weight: 500;
  white-space: nowrap;
  transition:
    background-color 120ms ease,
    border-color 120ms ease,
    color 120ms ease;
}

.bs-reset-btn:hover:not(:disabled) {
  background: var(--color-wash);
  border-color: color-mix(in srgb, var(--color-accent) 45%, var(--color-line));
  color: var(--color-accent);
}

.bs-reset-btn:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}

.bs-body {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 12px 14px 14px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

/* Live Mini Preview */
.bs-preview-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 11px 12px;
  border: 1px solid var(--color-line);
  border-radius: 10px;
  background: var(--color-wash);
}

.bs-preview-row {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  min-width: 0;
}

.bs-preview-row.out {
  flex-direction: row-reverse;
}

.bs-preview-row.out.align-left {
  flex-direction: row;
}

.bs-preview-avatar {
  width: 22px;
  height: 22px;
  border-radius: 50%;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 10px;
  font-weight: 600;
  margin-top: 2px;
}

.bs-preview-avatar.in {
  background: var(--color-surface-subtle);
  color: var(--color-muted);
  border: 1px solid var(--color-line);
}

.bs-preview-avatar.out {
  background: var(--color-accent-soft);
  color: var(--color-accent);
  border: 1px solid color-mix(in srgb, var(--color-accent) 26%, transparent);
}

.bs-preview-col {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  min-width: 0;
  max-width: 84%;
}

.bs-preview-row.out:not(.align-left) .bs-preview-col {
  align-items: flex-end;
}

.bs-preview-sender {
  font-size: 10px;
  font-weight: 600;
  color: var(--color-muted);
  line-height: 1.2;
}

.bs-preview-sender.self {
  color: var(--color-accent);
}

.bs-preview-bubble {
  padding: var(--bubble-pad-y, 8px) var(--bubble-pad-x, 13px);
  font-size: var(--bubble-font-size, 13.5px);
  line-height: var(--bubble-line-height, 1.68);
  box-shadow: var(--bubble-shadow);
  overflow-wrap: anywhere;
  transition:
    background 140ms ease,
    border-color 140ms ease,
    border-radius 140ms ease,
    box-shadow 140ms ease,
    color 140ms ease;
}

.bs-preview-bubble.in {
  background: var(--bubble-in-bg);
  color: var(--bubble-in-text, var(--color-ink));
  border: 1px solid var(--bubble-in-border);
  border-radius:
    var(--bubble-corner-radius, 4px)
    var(--bubble-radius, 14px)
    var(--bubble-radius, 14px)
    var(--bubble-radius, 14px);
}

.bs-preview-bubble.out {
  background: var(--bubble-out-bg);
  color: var(--bubble-out-text, var(--color-ink));
  border: 1px solid var(--bubble-out-border);
  border-radius:
    var(--bubble-radius, 14px)
    var(--bubble-corner-radius, 4px)
    var(--bubble-radius, 14px)
    var(--bubble-radius, 14px);
}

.bs-preview-row.out.align-left .bs-preview-bubble.out {
  border-radius:
    var(--bubble-corner-radius, 4px)
    var(--bubble-radius, 14px)
    var(--bubble-radius, 14px)
    var(--bubble-radius, 14px);
}

/* Sections */
.bs-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.bs-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.bs-section-label {
  font-size: 11px;
  font-weight: 600;
  color: var(--color-muted);
  letter-spacing: 0.02em;
}

/* Preset Grid */
.bs-preset-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 7px;
}

.bs-preset-card {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 6px;
  padding: 7px 7px 6px;
  border: 1px solid var(--color-line);
  border-radius: 9px;
  background: var(--color-surface);
  text-align: center;
  transition:
    border-color 140ms ease,
    background-color 140ms ease,
    box-shadow 140ms ease;
}

.bs-preset-card:hover {
  border-color: color-mix(in srgb, var(--color-accent) 45%, var(--color-line));
  background: var(--color-wash);
}

.bs-preset-card.active {
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
  box-shadow: 0 0 0 1px var(--color-accent);
}

.bs-preset-swatches {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 5px 5px;
  border-radius: 6px;
  background: var(--color-wash);
}

.bs-preset-pill {
  height: 11px;
  border: 1px solid transparent;
  display: block;
}

.bs-preset-pill.in {
  width: 66%;
  align-self: flex-start;
  border-radius: 2px 6px 6px 6px;
}

.bs-preset-pill.out {
  width: 66%;
  align-self: flex-end;
  border-radius: 6px 2px 6px 6px;
}

.bs-preset-name {
  font-size: 11px;
  font-weight: 500;
  color: var(--color-ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* Switch */
.bs-switch {
  position: relative;
  width: 32px;
  height: 18px;
  padding: 2px;
  border: 1px solid var(--color-line);
  border-radius: 999px;
  background: var(--color-surface-subtle);
  display: inline-flex;
  align-items: center;
  transition:
    background-color 140ms ease,
    border-color 140ms ease;
}

.bs-switch.checked {
  background: var(--color-accent);
  border-color: var(--color-accent);
}

.bs-switch-thumb {
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: #ffffff;
  box-shadow: 0 1px 2px rgb(0 0 0 / 24%);
  transition: transform 140ms ease;
}

.bs-switch.checked .bs-switch-thumb {
  transform: translateX(14px);
}

/* Custom Colors */
.bs-color-rows {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 9px 10px;
  border: 1px solid var(--color-line);
  border-radius: 9px;
  background: var(--color-wash);
  transition: opacity 140ms ease;
}

.bs-color-rows.muted {
  opacity: 0.82;
}

.bs-color-row {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.bs-color-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.bs-color-label {
  font-size: 11.5px;
  font-weight: 500;
  color: var(--color-ink);
}

.bs-color-hex {
  font-family: var(--font-family-mono);
  font-size: 10.5px;
  color: var(--color-muted);
}

.bs-color-controls {
  display: flex;
  align-items: center;
  gap: 8px;
}

.bs-color-picker-well {
  position: relative;
  width: 26px;
  height: 22px;
  border-radius: 6px;
  border: 1px solid color-mix(in srgb, var(--color-ink) 22%, transparent);
  overflow: hidden;
  flex-shrink: 0;
  cursor: pointer;
  box-shadow: inset 0 0 0 1px rgb(255 255 255 / 22%);
}

.bs-color-input {
  position: absolute;
  inset: -4px;
  width: calc(100% + 8px);
  height: calc(100% + 8px);
  opacity: 0;
  cursor: pointer;
}

.bs-swatches {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}

.bs-swatch {
  width: 20px;
  height: 20px;
  padding: 0;
  border-radius: 50%;
  border: 1px solid color-mix(in srgb, var(--color-ink) 22%, transparent);
  transition:
    transform 120ms ease,
    box-shadow 120ms ease;
}

.bs-swatch:hover {
  transform: scale(1.1);
}

.bs-swatch.active {
  box-shadow:
    0 0 0 2px var(--color-panel),
    0 0 0 3.5px var(--color-accent);
}

.bs-hint {
  font-size: 10.5px;
  color: var(--color-muted);
  line-height: 1.4;
}

/* Controls & Sliders */
.bs-control-group {
  display: flex;
  flex-direction: column;
  gap: 9px;
}

.bs-control-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.bs-control-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--color-ink);
  white-space: nowrap;
}

.bs-segmented {
  display: inline-flex;
  align-items: center;
  padding: 2px;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  background: var(--color-wash);
  gap: 2px;
}

.bs-seg-btn {
  padding: 3px 9px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--color-muted);
  font-size: 11px;
  font-weight: 500;
  white-space: nowrap;
  transition:
    background-color 120ms ease,
    color 120ms ease,
    box-shadow 120ms ease;
}

.bs-seg-btn:hover:not(.active) {
  color: var(--color-ink);
}

.bs-seg-btn.active {
  background: var(--color-surface);
  color: var(--color-ink);
  font-weight: 600;
  box-shadow: 0 1px 2px rgb(15 23 42 / 10%);
}

.bs-slider-row {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.bs-slider-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.bs-slider-val {
  font-family: var(--font-family-mono);
  font-size: 11px;
  color: var(--color-muted);
}

.bs-slider {
  width: 100%;
  height: 4px;
  margin: 4px 0;
  accent-color: var(--color-accent);
  cursor: pointer;
}

@media (max-width: 640px) {
  .bubble-style-popover {
    position: fixed;
    top: calc(58px + env(safe-area-inset-top));
    right: 12px;
    left: 12px;
    width: auto;
    max-width: none;
    max-height: calc(100dvh - 76px);
  }
}
</style>
