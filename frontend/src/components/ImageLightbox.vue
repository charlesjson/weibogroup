<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { imageShape, type ImageShape } from '../utils/image-shape';
import { formatNumber, formatPercent } from '../utils/format';

const props = defineProps<{ src: string }>();
const emit = defineEmits<{ close: [] }>();
const dialog = ref<HTMLDialogElement | null>(null);
const viewport = ref<HTMLDivElement | null>(null);
const dimensions = ref<{ width: number; height: number }>({ width: 0, height: 0 });
const available = ref<{ width: number; height: number }>({ width: 0, height: 0 });
const mode = ref<'fit' | 'width' | 'height' | 'actual' | 'zoom'>('fit');
const zoom = ref<number>(1);
const failed = ref<boolean>(false);
let observer: ResizeObserver | undefined;

const shape = computed<ImageShape>(() => imageShape(dimensions.value.width, dimensions.value.height));
const fitScale = computed<number>(() => {
  const { width, height }: typeof dimensions.value = dimensions.value;
  if (!width || !height || !available.value.width || !available.value.height) return 1;
  return Math.min(1, available.value.width / width, available.value.height / height);
});
const scale = computed<number>(() => {
  if (mode.value === 'actual') return 1;
  if (mode.value === 'zoom') return zoom.value;
  if (mode.value === 'width' && available.value.width && dimensions.value.width) {
    return Math.min(1, available.value.width / dimensions.value.width);
  }
  if (mode.value === 'height' && available.value.height && dimensions.value.height) {
    return Math.min(1, available.value.height / dimensions.value.height);
  }
  return fitScale.value;
});
const imageStyle = computed<{ width: string; height: string } | undefined>(() =>
  dimensions.value.width
    ? {
        width: `${dimensions.value.width * scale.value}px`,
        height: `${dimensions.value.height * scale.value}px`,
      }
    : undefined,
);

function reset(): void {
  dimensions.value = { width: 0, height: 0 };
  mode.value = 'fit';
  zoom.value = 1;
  failed.value = false;
  viewport.value?.scrollTo(0, 0);
}

watch(() => props.src, reset);

function loaded(event: Event): void {
  const image: EventTarget | null = event.target;
  if (!(image instanceof HTMLImageElement)) return;
  dimensions.value = { width: image.naturalWidth, height: image.naturalHeight };
  mode.value = 'fit';
}

function setMode(value: 'fit' | 'width' | 'height' | 'actual'): void {
  mode.value = value;
  void nextTick(() => viewport.value?.scrollTo(0, 0));
}

async function zoomBy(factor: number): Promise<void> {
  if (!dimensions.value.width || failed.value) return;
  const area: HTMLDivElement | null = viewport.value;
  const previous: number = scale.value;
  const centerX: number = area ? area.scrollLeft + area.clientWidth / 2 : 0;
  const centerY: number = area ? area.scrollTop + area.clientHeight / 2 : 0;
  zoom.value = Math.min(8, Math.max(Math.min(0.01, fitScale.value), previous * factor));
  mode.value = 'zoom';
  await nextTick();
  if (area) {
    const ratio: number = scale.value / previous;
    area.scrollLeft = centerX * ratio - area.clientWidth / 2;
    area.scrollTop = centerY * ratio - area.clientHeight / 2;
  }
}

function keydown(event: KeyboardEvent): void {
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (event.key === '+' || event.key === '=') {
    event.preventDefault();
    void zoomBy(1.25);
  } else if (event.key === '-') {
    event.preventDefault();
    void zoomBy(0.8);
  } else if (event.key === '0') {
    event.preventDefault();
    setMode('fit');
  } else if (event.key === '1') {
    event.preventDefault();
    setMode('actual');
  }
}

onMounted(() => {
  dialog.value?.showModal();
  if (!viewport.value) return;
  observer = new ResizeObserver(([entry]) => {
    if (entry) available.value = { width: entry.contentRect.width, height: entry.contentRect.height };
  });
  observer.observe(viewport.value);
});
onBeforeUnmount(() => {
  observer?.disconnect();
  dialog.value?.close();
});
</script>

<template>
  <Teleport to="body">
    <dialog
      ref="dialog"
      class="lightbox-overlay"
      :aria-label="$t('viewer.imagePreview')"
      @cancel.prevent="emit('close')"
      @keydown.stop="keydown"
    >
      <header class="lightbox-toolbar">
        <div class="lightbox-controls">
          <button
            type="button"
            :disabled="!dimensions.width || failed"
            :aria-label="$t('viewer.imageZoomOut')"
            @click="zoomBy(0.8)"
          >
            −
          </button>
          <span class="lightbox-scale">{{ formatPercent(scale) }}</span>
          <button
            type="button"
            :disabled="!dimensions.width || failed"
            :aria-label="$t('viewer.imageZoomIn')"
            @click="zoomBy(1.25)"
          >
            +
          </button>
          <button
            type="button"
            :disabled="!dimensions.width || failed"
            :aria-pressed="mode === 'fit'"
            @click="setMode('fit')"
          >
            {{ $t('viewer.imageFitWindow') }}
          </button>
          <button
            v-if="shape === 'tall'"
            type="button"
            :aria-pressed="mode === 'width'"
            @click="setMode('width')"
          >
            {{ $t('viewer.imageFitWidth') }}
          </button>
          <button
            v-if="shape === 'wide'"
            type="button"
            :aria-pressed="mode === 'height'"
            @click="setMode('height')"
          >
            {{ $t('viewer.imageFitHeight') }}
          </button>
          <button
            type="button"
            :disabled="!dimensions.width || failed"
            :aria-pressed="mode === 'actual'"
            @click="setMode('actual')"
          >
            {{ $t('viewer.imageActualSize') }}
          </button>
        </div>
        <span v-if="dimensions.width" class="lightbox-dimensions"
          >{{ formatNumber(dimensions.width) }} × {{ formatNumber(dimensions.height) }}</span
        >
        <button
          type="button"
          class="lightbox-close"
          autofocus
          :aria-label="$t('common.close')"
          @click="emit('close')"
        >
          ✕
        </button>
      </header>
      <div ref="viewport" class="lightbox-viewport" tabindex="0" @click.self="emit('close')">
        <p v-if="failed" class="lightbox-error" role="alert">{{ $t('viewer.imageExpired') }}</p>
        <div v-else class="lightbox-canvas" @click.self="emit('close')">
          <img
            :key="src"
            class="lightbox-img"
            :class="{ 'is-actual-size': mode === 'actual' }"
            :src="src"
            :alt="$t('viewer.imagePreview')"
            :style="imageStyle"
            draggable="false"
            @load="loaded"
            @error="failed = true"
            @click="setMode(mode === 'actual' ? 'fit' : 'actual')"
          />
        </div>
      </div>
    </dialog>
  </Teleport>
</template>

<style scoped>
.lightbox-overlay {
  position: fixed;
  inset: 0;
  width: 100vw;
  height: 100vh;
  height: 100dvh;
  max-width: none;
  max-height: none;
  margin: 0;
  padding: 0;
  border: 0;
  background: rgb(0 0 0 / 90%);
  color: #fff;
  overflow: hidden;
}
.lightbox-overlay[open] {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
}
.lightbox-toolbar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  padding: 12px 16px;
  background: rgb(0 0 0 / 40%);
}
.lightbox-controls {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  flex: 1;
  min-width: 0;
}
.lightbox-toolbar button {
  min-width: 36px;
  min-height: 36px;
  padding: 6px 10px;
  border: 1px solid rgb(255 255 255 / 25%);
  border-radius: 6px;
  background: rgb(255 255 255 / 10%);
  color: #fff;
  font-size: 13px;
  cursor: pointer;
}
.lightbox-toolbar button:hover,
.lightbox-toolbar button[aria-pressed='true'] {
  background: rgb(255 255 255 / 25%);
}
.lightbox-toolbar button:disabled {
  opacity: 0.4;
  cursor: default;
}
.lightbox-toolbar button:focus-visible {
  outline: 2px solid #fff;
  outline-offset: 2px;
}
.lightbox-scale {
  min-width: 48px;
  text-align: center;
  font-size: 12px;
}
.lightbox-dimensions {
  color: rgb(255 255 255 / 70%);
  font-size: 12px;
}
.lightbox-close {
  margin-left: auto;
  flex-shrink: 0;
  align-self: flex-start;
}
.lightbox-viewport {
  min-width: 0;
  min-height: 0;
  overflow: auto;
  padding: 24px;
  overscroll-behavior: contain;
  touch-action: pan-x pan-y pinch-zoom;
}
.lightbox-canvas {
  width: max-content;
  min-width: 100%;
  min-height: 100%;
  display: grid;
  place-items: center;
}
.lightbox-img {
  display: block;
  max-width: none;
  max-height: none;
  border-radius: 6px;
  box-shadow: 0 8px 40px rgb(0 0 0 / 50%);
  cursor: zoom-in;
}
.lightbox-img.is-actual-size {
  cursor: zoom-out;
}
.lightbox-error {
  padding: 24px;
  text-align: center;
}
@media (max-width: 520px) {
  .lightbox-toolbar {
    padding: 8px;
    gap: 6px;
  }
  .lightbox-controls {
    gap: 4px;
  }
  .lightbox-dimensions {
    order: 3;
    width: 100%;
  }
  .lightbox-viewport {
    padding: 12px;
  }
}
</style>
