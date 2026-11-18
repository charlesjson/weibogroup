import { computed, ref, type ComputedRef, type Ref } from 'vue';
import type { AiRangeMode } from '../api/ai';

export interface AiRange {
  from: string;
  to: string;
}

export interface UseAiRangeResult {
  rangeModes: readonly AiRangeMode[];
  rangeMode: Ref<AiRangeMode>;
  anchorDate: Ref<string>;
  selectedRange: ComputedRef<AiRange>;
  changeAnchor: (offset: number) => void;
}

const rangeModes: readonly AiRangeMode[] = ['day', 'week', 'month', 'quarter', 'year'];

function isoDate(date: Date): string {
  const year: string = String(date.getFullYear()).padStart(4, '0');
  const month: string = String(date.getMonth() + 1).padStart(2, '0');
  const day: string = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function anchorAsDate(value: string): Date {
  const parts: string[] = value.split('-');
  const year: number = Number(parts[0]);
  const month: number = Number(parts[1]);
  const day: number = Number(parts[2]);
  return new Date(year, month - 1, day);
}

export function rangeFor(mode: AiRangeMode, value: string): AiRange {
  const anchor: Date = anchorAsDate(value);
  if (mode === 'day') return { from: isoDate(anchor), to: isoDate(anchor) };
  if (mode === 'week') {
    const mondayOffset: number = (anchor.getDay() + 6) % 7;
    const fromDate: Date = new Date(anchor);
    fromDate.setDate(anchor.getDate() - mondayOffset);
    const toDate: Date = new Date(fromDate);
    toDate.setDate(fromDate.getDate() + 6);
    return { from: isoDate(fromDate), to: isoDate(toDate) };
  }
  if (mode === 'month') {
    const fromDate: Date = new Date(anchor.getFullYear(), anchor.getMonth(), 1);
    const toDate: Date = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 0);
    return { from: isoDate(fromDate), to: isoDate(toDate) };
  }
  if (mode === 'quarter') {
    const quarterStartMonth: number = Math.floor(anchor.getMonth() / 3) * 3;
    const fromDate: Date = new Date(anchor.getFullYear(), quarterStartMonth, 1);
    const toDate: Date = new Date(anchor.getFullYear(), quarterStartMonth + 3, 0);
    return { from: isoDate(fromDate), to: isoDate(toDate) };
  }
  const fromDate: Date = new Date(anchor.getFullYear(), 0, 1);
  const toDate: Date = new Date(anchor.getFullYear(), 12, 0);
  return { from: isoDate(fromDate), to: isoDate(toDate) };
}

export function useAiRange(): UseAiRangeResult {
  const rangeMode: Ref<AiRangeMode> = ref<AiRangeMode>('day');
  const anchorDate: Ref<string> = ref<string>(isoDate(new Date()));
  const selectedRange: ComputedRef<AiRange> = computed<AiRange>(() =>
    rangeFor(rangeMode.value, anchorDate.value),
  );

  function changeAnchor(offset: number): void {
    const date: Date = anchorAsDate(anchorDate.value);
    if (rangeMode.value === 'day') date.setDate(date.getDate() + offset);
    if (rangeMode.value === 'week') date.setDate(date.getDate() + offset * 7);
    if (rangeMode.value === 'month') {
      date.setDate(1);
      date.setMonth(date.getMonth() + offset);
    }
    if (rangeMode.value === 'quarter') {
      date.setDate(1);
      date.setMonth(date.getMonth() + offset * 3);
    }
    if (rangeMode.value === 'year') {
      date.setDate(1);
      date.setFullYear(date.getFullYear() + offset);
    }
    anchorDate.value = isoDate(date);
  }

  return { rangeModes, rangeMode, anchorDate, selectedRange, changeAnchor };
}
