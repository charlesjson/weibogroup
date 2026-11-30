<script setup lang="ts">
import DatePicker from 'ant-design-vue/es/date-picker';
import en from 'ant-design-vue/es/date-picker/locale/en_US';
import zh from 'ant-design-vue/es/date-picker/locale/zh_CN';
import type { Dayjs } from 'dayjs';
import 'dayjs/locale/zh-cn';
import { useI18n } from 'vue-i18n';
import type { Ref } from 'vue';

const model = defineModel<string>({ required: true });
const props = withDefaults(
  defineProps<{
    label: string;
    min?: string;
    max?: string;
    allowClear?: boolean;
  }>(),
  { allowClear: true },
);
const { locale }: { locale: Ref<string> } = useI18n();

function updateDate(value: string | Dayjs | null | undefined) {
  model.value = typeof value === 'string' ? value : (value?.format('YYYY-MM-DD') ?? '');
}

function disabledDate(day: Dayjs) {
  const value: string = day.format('YYYY-MM-DD');
  return Boolean((props.min && value < props.min) || (props.max && value > props.max));
}
</script>

<template>
  <DatePicker
    :value="model || undefined"
    format="YYYY-MM-DD"
    value-format="YYYY-MM-DD"
    :locale="locale === 'zh-CN' ? zh : en"
    :placeholder="label"
    :aria-label="label"
    :allow-clear="allowClear"
    :disabled-date="disabledDate"
    @update:value="updateDate"
  />
</template>
