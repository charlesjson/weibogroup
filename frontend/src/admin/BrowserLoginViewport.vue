<script setup lang="ts">
import { ref, watch, onBeforeUnmount } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import { getOnboardingSession } from '../api/admin';

const props = defineProps<{
  sessionId: number;
}>();

const emit = defineEmits<{
  (e: 'status', payload: { status: string; accountId?: string | null; error?: string | null }): void;
  (e: 'error', message: string): void;
}>();

const { t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });

const canvasEl = ref<HTMLCanvasElement | null>(null);
const frameWidth = ref(960);
const frameHeight = ref(720);
const frameReady = ref(false);
const quickText = ref('');

let ws: WebSocket | null = null;
let pointerDragging = false;
let lastMoveSent = 0;
let frameDrawPending = false;
let frameRafId: number | null = null;
let latestFrameUrl = '';
let disposed = false;

const preventKeyNames = new Set([
  'Backspace',
  'Tab',
  'Enter',
  'Delete',
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  ' ',
]);

function closeSocket(): void {
  pointerDragging = false;
  latestFrameUrl = '';
  if (frameRafId !== null) {
    cancelAnimationFrame(frameRafId);
    frameRafId = null;
  }
  frameDrawPending = false;
  if (!ws) return;
  const active = ws;
  ws = null;
  active.onmessage = null;
  active.onerror = null;
  active.onclose = null;
  try {
    active.close();
  } catch {
    // ignore close errors
  }
}

function send(payload: Record<string, unknown>): void {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // ignore closed socket race
  }
}

function scheduleDrawFrame(base64Jpeg: string, width?: number, height?: number): void {
  if (width && width > 0) frameWidth.value = width;
  if (height && height > 0) frameHeight.value = height;
  latestFrameUrl = 'data:image/jpeg;base64,' + base64Jpeg;
  if (frameDrawPending) return;
  frameDrawPending = true;
  frameRafId = requestAnimationFrame(() => {
    frameRafId = null;
    frameDrawPending = false;
    const url = latestFrameUrl;
    const canvas = canvasEl.value;
    if (disposed || !url || !canvas) return;
    const img = new Image();
    img.onload = () => {
      if (disposed) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      frameReady.value = true;
    };
    img.src = url;
  });
}

function connect(id: number): void {
  closeSocket();
  frameReady.value = false;
  quickText.value = '';
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const sock = new WebSocket(`${proto}//${location.host}/ws/onboarding/${id}`);
  ws = sock;

  let finished = false;

  sock.onmessage = (event: MessageEvent) => {
    if (disposed || ws !== sock) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(String(event.data)) as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg.type === 'frame' && typeof msg.data === 'string') {
      const w = typeof msg.width === 'number' ? msg.width : undefined;
      const h = typeof msg.height === 'number' ? msg.height : undefined;
      scheduleDrawFrame(msg.data, w, h);
      return;
    }
    if (msg.type === 'status' && typeof msg.status === 'string') {
      const w = typeof msg.width === 'number' ? msg.width : undefined;
      const h = typeof msg.height === 'number' ? msg.height : undefined;
      if (w && w > 0) frameWidth.value = w;
      if (h && h > 0) frameHeight.value = h;
      const st = msg.status;
      if (['success', 'failed', 'expired', 'canceled'].includes(st)) {
        finished = true;
        closeSocket();
      }
      emit('status', {
        status: st,
        accountId: typeof msg.accountId === 'string' ? msg.accountId : null,
        error: typeof msg.error === 'string' ? msg.error : null,
      });
    }
  };

  sock.onerror = () => {
    if (!disposed && !finished && ws === sock) {
      emit('error', t('admin.ui.onboarding.failed'));
    }
  };

  sock.onclose = () => {
    if (ws === sock) ws = null;
    if (disposed || finished) return;
    void getOnboardingSession<{
      session: { status: string; accountId: string | null; error: string | null };
    }>(id)
      .then(({ session }) => {
        if (disposed || finished) return;
        const st = ['success', 'failed', 'expired', 'canceled'].includes(session.status)
          ? session.status
          : 'canceled';
        emit('status', { status: st, accountId: session.accountId, error: session.error });
      })
      .catch(() => undefined);
  };
}

function pointerCoords(e: PointerEvent | WheelEvent): { x: number; y: number } {
  const canvas = canvasEl.value;
  if (!canvas) return { x: 0, y: 0 };
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
  const x = ((e.clientX - rect.left) * canvas.width) / rect.width;
  const y = ((e.clientY - rect.top) * canvas.height) / rect.height;
  return {
    x: Math.max(0, Math.min(canvas.width, Math.round(x))),
    y: Math.max(0, Math.min(canvas.height, Math.round(y))),
  };
}

function mouseButtonName(btn: number): string {
  if (btn === 2) return 'right';
  if (btn === 1) return 'middle';
  return 'left';
}

function onPointerDown(e: PointerEvent): void {
  const canvas = canvasEl.value;
  if (!canvas) return;
  canvas.focus();
  if (e.pointerId !== undefined) {
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {
      // ignore unsupported capture
    }
  }
  pointerDragging = true;
  const { x, y } = pointerCoords(e);
  send({
    type: 'mouse',
    action: 'down',
    x,
    y,
    button: mouseButtonName(e.button),
    clickCount: Math.max(1, e.detail || 1),
  });
}

function onPointerMove(e: PointerEvent): void {
  const now = performance.now();
  const minInterval = pointerDragging ? 24 : 50;
  if (now - lastMoveSent < minInterval) return;
  lastMoveSent = now;
  const { x, y } = pointerCoords(e);
  send({ type: 'mouse', action: 'move', x, y, button: 'none' });
}

function onPointerUp(e: PointerEvent): void {
  if (!pointerDragging) return;
  pointerDragging = false;
  const { x, y } = pointerCoords(e);
  send({ type: 'mouse', action: 'up', x, y, button: mouseButtonName(e.button), clickCount: 1 });
}

function onWheel(e: WheelEvent): void {
  const { x, y } = pointerCoords(e);
  send({ type: 'wheel', x, y, deltaX: Math.round(e.deltaX), deltaY: Math.round(e.deltaY) });
}

function keyModifiers(e: KeyboardEvent): number {
  let mod = 0;
  if (e.altKey) mod |= 1;
  if (e.ctrlKey) mod |= 2;
  if (e.metaKey) mod |= 4;
  if (e.shiftKey) mod |= 8;
  return mod;
}

function onKeyDown(e: KeyboardEvent): void {
  if (e.key === 'Escape' || e.isComposing) return;
  const hasText = e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey;
  if (preventKeyNames.has(e.key) || hasText) {
    e.preventDefault();
  }
  send({
    type: 'key',
    action: 'down',
    key: e.key,
    code: e.code,
    keyCode: e.keyCode || 0,
    modifiers: keyModifiers(e),
    ...(hasText ? { text: e.key } : {}),
  });
}

function onKeyUp(e: KeyboardEvent): void {
  if (e.key === 'Escape' || e.isComposing) return;
  send({
    type: 'key',
    action: 'up',
    key: e.key,
    code: e.code,
    keyCode: e.keyCode || 0,
    modifiers: keyModifiers(e),
  });
}

function sendQuickText(): void {
  const text = quickText.value;
  if (!text) return;
  send({ type: 'text', text });
  quickText.value = '';
}

watch(
  () => props.sessionId,
  (id) => {
    if (id > 0) connect(id);
    else closeSocket();
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  disposed = true;
  closeSocket();
});
</script>

<template>
  <p class="browser-hint">{{ $t('admin.ui.onboarding.browserHint') }}</p>
  <div class="browser-stage">
    <canvas
      ref="canvasEl"
      class="browser-canvas"
      :width="frameWidth"
      :height="frameHeight"
      tabindex="0"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="onPointerUp"
      @wheel.prevent="onWheel"
      @keydown="onKeyDown"
      @keyup="onKeyUp"
    />
    <div v-if="!frameReady" class="browser-loading">
      <div class="spinner" aria-hidden="true"></div>
    </div>
  </div>
  <div class="browser-toolbar">
    <input
      v-model="quickText"
      class="admin-control browser-text-input"
      type="text"
      autocomplete="off"
      :placeholder="$t('admin.ui.onboarding.browserInputPlaceholder')"
      @keydown.enter.prevent="sendQuickText"
    />
    <button class="secondary-btn" type="button" :disabled="!quickText" @click="sendQuickText">
      {{ $t('admin.ui.onboarding.browserSendText') }}
    </button>
    <button class="secondary-btn" type="button" @click="send({ type: 'reload' })">
      {{ $t('admin.ui.onboarding.browserReload') }}
    </button>
    <button class="secondary-btn" type="button" @click="send({ type: 'navigate', target: 'signin' })">
      {{ $t('admin.ui.onboarding.browserReset') }}
    </button>
  </div>
</template>

<style scoped>
.browser-hint {
  margin: 0;
  font-size: 12px;
  color: var(--color-muted);
  text-align: center;
}
.browser-stage {
  position: relative;
  width: 100%;
  border: 1px solid var(--color-line);
  border-radius: 10px;
  overflow: hidden;
  background: #f5f6f8;
}
.browser-canvas {
  display: block;
  width: 100%;
  height: auto;
  aspect-ratio: 4 / 3;
  cursor: default;
  touch-action: none;
  outline: none;
}
.browser-canvas:focus {
  box-shadow: inset 0 0 0 2px var(--color-accent);
}
.browser-loading {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  background: rgb(255 255 255 / 72%);
  pointer-events: none;
}
.browser-toolbar {
  width: 100%;
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.browser-text-input {
  flex: 1 1 220px;
  min-width: 160px;
}
.secondary-btn {
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: var(--color-wash);
  color: var(--color-ink);
  padding: 7px 12px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}
.secondary-btn:disabled {
  opacity: 0.5;
  cursor: default;
}
.spinner {
  width: 34px;
  height: 34px;
  border-radius: 50%;
  border: 3px solid var(--color-line);
  border-top-color: var(--color-accent);
  animation: spin 0.8s linear infinite;
}
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
