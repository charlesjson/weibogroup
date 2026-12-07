<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useNotifyCopy } from './labels';

const props = defineProps<{
  hasChannel: boolean;
  hasBinding: boolean;
  hasTarget: boolean;
  hasRule: boolean;
}>();

const emit = defineEmits<{
  action: [step: 1 | 2 | 3 | 4];
}>();

const { copy } = useNotifyCopy();

const steps = computed(() => [
  {
    id: 1 as const,
    done: props.hasChannel,
    title: copy('step1Title'),
    desc: copy('step1Desc'),
    action: props.hasChannel ? copy('step1ActionAlt') : copy('step1Action'),
  },
  {
    id: 2 as const,
    done: props.hasBinding,
    title: copy('step2Title'),
    desc: copy('step2Desc'),
    action: copy('step2Action'),
  },
  {
    id: 3 as const,
    done: props.hasTarget,
    title: copy('step3Title'),
    desc: copy('step3Desc'),
    action: copy('step3Action'),
  },
  {
    id: 4 as const,
    done: props.hasRule,
    title: copy('step4Title'),
    desc: copy('step4Desc'),
    action: copy('step4Action'),
  },
]);

const doneCount = computed<number>(() => steps.value.filter((s) => s.done).length);
const allDone = computed<boolean>(() => doneCount.value === steps.value.length);

const expanded = ref<boolean>(!allDone.value);

watch(allDone, (complete) => {
  if (complete) expanded.value = false;
});
</script>

<template>
  <section v-if="!allDone" class="setup-guide" :class="{ 'is-collapsed': !expanded }">
    <header class="setup-guide-head">
      <div class="setup-guide-copy">
        <div class="setup-guide-title-row">
          <strong>{{ copy('setupTitle') }}</strong>
          <span class="entity-count">
            {{ copy('setupProgress', { done: doneCount, total: steps.length }) }}
          </span>
        </div>
        <p>{{ copy('setupSubtitle') }}</p>
      </div>
      <button
        type="button"
        class="entity-action"
        :aria-expanded="expanded"
        @click="expanded = !expanded"
      >
        {{ expanded ? copy('setupCollapse') : copy('setupExpand') }}
      </button>
    </header>

    <ol v-if="expanded" class="setup-steps">
      <li v-for="step in steps" :key="step.id" class="setup-step" :class="{ 'is-done': step.done }">
        <span class="setup-step-num" aria-hidden="true">{{ step.done ? '✓' : step.id }}</span>
        <div class="setup-step-body">
          <strong>{{ step.title }}</strong>
          <p>{{ step.desc }}</p>
        </div>
        <button
          type="button"
          class="entity-action setup-step-btn"
          :disabled="step.id > 1 && !hasChannel"
          @click="emit('action', step.id)"
        >
          {{ step.action }}
        </button>
      </li>
    </ol>
  </section>
</template>
